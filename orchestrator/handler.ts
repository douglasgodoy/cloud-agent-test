import {
  DynamoDBClient,
  PutItemCommand,
  GetItemCommand,
  UpdateItemCommand,
  ScanCommand,
} from "@aws-sdk/client-dynamodb";
import {
  EC2Client,
  RunInstancesCommand,
  TerminateInstancesCommand,
} from "@aws-sdk/client-ec2";
import type { RunInstancesCommandInput } from "@aws-sdk/client-ec2";
import {
  S3Client,
  ListObjectsV2Command,
  GetObjectCommand,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import { uploadToGcs, createTestMatrix, getTestMatrix, listGcsObjects, downloadGcsObject } from "./ftl-client";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { v4 as uuidv4 } from "uuid";
import {
  sendTelegramNotification,
  sendTelegramVideo,
  sendTelegramMessage,
  sendLaunchNotification,
  sendConcurrencyWarning,
  sendTimeoutAlert,
  sendGitLabComment,
  estimateCost,
} from "./notifications";

import type {
  APIGatewayProxyEventV2,
  APIGatewayProxyResultV2,
  SQSEvent,
  ScheduledEvent,
} from "aws-lambda";

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

const TABLE_NAME = process.env.TABLE_NAME!;
const LAUNCH_TEMPLATE_ID = process.env.LAUNCH_TEMPLATE_ID!;
const SUBNET_ID = process.env.SUBNET_ID!;
const S3_BUCKET = process.env.S3_BUCKET!;
const REGION = process.env.AWS_REGION ?? "us-east-1";
const AGENT_API_TOKEN = process.env.AGENT_API_TOKEN!;
const RESULT_QUEUE_URL = process.env.RESULT_QUEUE_URL ?? "";
const DEFAULT_REPO_URL = process.env.REPO_URL ?? "";
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN ?? "";
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID ?? "";
const AI_PROVIDER_ENV = process.env.AI_PROVIDER ?? "claude";
const AI_MODEL_ENV = process.env.AI_MODEL ?? "claude-sonnet-4-6";
const AI_API_KEY_ENV = process.env.AI_API_KEY ?? "";
const E2E_TEST_CPF = process.env.E2E_TEST_CPF ?? "";
const E2E_TEST_PASSWORD = process.env.E2E_TEST_PASSWORD ?? "";
const E2E_TEST_DOB = process.env.E2E_TEST_DOB ?? "";
const E2E_TEST_PHONE = process.env.E2E_TEST_PHONE ?? "";
const PROJECT_SUBDIR = process.env.PROJECT_SUBDIR ?? "";
const GIT_PUSH_TOKEN = process.env.GIT_PUSH_TOKEN ?? "";
const GCP_SA_KEY_JSON_RAW = process.env.GCP_SA_KEY_JSON || "";
const GCP_SA_KEY_JSON = GCP_SA_KEY_JSON_RAW
  ? Buffer.from(GCP_SA_KEY_JSON_RAW, "base64").toString("utf-8")
  : "";
const GCP_PROJECT_ID = process.env.GCP_PROJECT_ID || "";
const GCS_BUCKET = process.env.GCS_BUCKET || "";

// ---------------------------------------------------------------------------
// SDK clients (reused across warm invocations)
// ---------------------------------------------------------------------------

const dynamo = new DynamoDBClient({ region: REGION });
const ec2 = new EC2Client({ region: REGION });
const s3 = new S3Client({ region: REGION });

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function jsonResponse(
  statusCode: number,
  body: unknown,
): APIGatewayProxyResultV2 {
  return {
    statusCode,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

function authorize(event: APIGatewayProxyEventV2): boolean {
  const header = event.headers?.authorization ?? "";
  return header === `Bearer ${AGENT_API_TOKEN}`;
}

function buildUserData(params: Record<string, string>): string {
  // cloud-init cc_scripts_user on this AMI runs user-data scripts via /bin/sh
  // (dash) regardless of shebang. Use a thin POSIX-compatible wrapper that
  // re-execs itself under bash, so the real script gets bash features.
  const envExports = Object.entries(params)
    .map(([k, v]) => `export ${k}="${v}"`)
    .join("\n");

  const lines = [
    "#!/bin/sh",
    '# Re-exec under bash for pipefail support',
    'if [ -z "$BASH_VERSION" ]; then exec /bin/bash "$0" "$@"; fi',
    "set -euo pipefail",
    "exec > /var/log/cloud-agent-userdata.log 2>&1",
    "",
    envExports,
    "",
    `s3log() { aws s3 cp - "s3://${S3_BUCKET}/runs/\${RUN_ID}/userdata.log" --region "\${AWS_REGION}" < /var/log/cloud-agent-userdata.log 2>/dev/null || true; }`,
    "trap s3log EXIT",
    "",
    "echo '=== userdata started ==='",
    "echo \"RUN_ID=\${RUN_ID} REPO_URL=\${REPO_URL%%@*}(redacted)\"",
    "",
    "# Install agent-runner-ftl if not pre-baked",
    "if [ ! -f /usr/local/bin/agent-runner-ftl.sh ]; then",
    "  echo 'Waiting for dpkg lock (unattended-upgrades)...'",
    "  for i in $(seq 1 30); do fuser /var/lib/dpkg/lock-frontend >/dev/null 2>&1 || break; echo \"  lock held, waiting ($i/30)...\"; sleep 10; done",
    "  echo 'Installing dependencies...'",
    "  apt-get update -qq && apt-get install -y awscli git curl jq unzip nodejs",
    "  curl -fsSL https://github.com/mikefarah/yq/releases/latest/download/yq_linux_amd64 -o /usr/local/bin/yq && chmod +x /usr/local/bin/yq",
    `  aws s3 cp s3://${S3_BUCKET}/bootstrap/agent-runner-ftl.sh /usr/local/bin/agent-runner-ftl.sh`,
    "  chmod +x /usr/local/bin/agent-runner-ftl.sh",
    `  aws s3 cp s3://${S3_BUCKET}/bootstrap/ai-analyzer.js /usr/local/bin/ai-analyzer.js`,
    `  aws s3 sync s3://${S3_BUCKET}/bootstrap/prompts/ /usr/local/bin/prompts/`,
    "fi",
    "",
    "echo 'Launching agent-runner-ftl.sh...'",
    "s3log",
    "exec /usr/local/bin/agent-runner-ftl.sh",
  ];
  return Buffer.from(lines.join("\n")).toString("base64");
}

// ---------------------------------------------------------------------------
// POST /agents/run
// ---------------------------------------------------------------------------

interface DispatchBody {
  branch: string;
  test_suite?: string;
  ami_id?: string;
  repo_url?: string;
  ai_provider?: string;   // claude | gemini | openai (overrides Lambda env default)
  ai_model?: string;      // model name override
  main_branch?: string;   // default: "main"
}

async function dispatchHandler(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  if (!authorize(event)) {
    return jsonResponse(401, { message: "Unauthorized" });
  }

  let body: DispatchBody;
  try {
    body = JSON.parse(event.body ?? "{}");
  } catch {
    return jsonResponse(400, { message: "Invalid JSON body" });
  }

  if (!body.branch) {
    return jsonResponse(400, { message: "branch is required" });
  }

  // Check active instances ------------------------------------------------

  const MAX_CONCURRENT = 1;
  const STALE_LAUNCHING_MINUTES = 15;

  const activeScan = await dynamo.send(
    new ScanCommand({
      TableName: TABLE_NAME,
      FilterExpression: "#st IN (:launching, :running)",
      ExpressionAttributeNames: { "#st": "status" },
      ExpressionAttributeValues: {
        ":launching": { S: "launching" },
        ":running": { S: "running" },
      },
    }),
  );

  const activeItems = activeScan.Items ?? [];
  const staleCutoff = new Date(
    Date.now() - STALE_LAUNCHING_MINUTES * 60 * 1000,
  ).toISOString();

  // Auto-terminate runs stuck in "launching" for too long
  const staleRuns = activeItems.filter(
    (item) =>
      item.status?.S === "launching" &&
      item.startedAt?.S &&
      item.startedAt.S < staleCutoff,
  );

  for (const item of staleRuns) {
    const staleRunId = item.runId?.S;
    const staleInstanceId = item.instanceId?.S;
    if (!staleRunId) continue;

    if (staleInstanceId) {
      try {
        await ec2.send(
          new TerminateInstancesCommand({ InstanceIds: [staleInstanceId] }),
        );
      } catch (e) {
        console.warn(`Failed to terminate stale instance ${staleInstanceId}:`, e);
      }
    }

    await dynamo.send(
      new UpdateItemCommand({
        TableName: TABLE_NAME,
        Key: { runId: { S: staleRunId } },
        UpdateExpression: "SET #st = :timeout",
        ExpressionAttributeNames: { "#st": "status" },
        ExpressionAttributeValues: { ":timeout": { S: "timeout" } },
      }),
    );

    console.log(`Auto-terminated stale launching run ${staleRunId} (>${STALE_LAUNCHING_MINUTES}min)`);
  }

  const activeCount = activeItems.length - staleRuns.length;

  // If there are active runs, terminate them and start fresh with latest changes
  const activeRuns = activeItems.filter(
    (item) => !staleRuns.includes(item),
  );

  for (const item of activeRuns) {
    const oldRunId = item.runId?.S;
    const oldInstanceId = item.instanceId?.S;
    if (!oldRunId) continue;

    if (oldInstanceId && oldInstanceId !== "") {
      try {
        await ec2.send(
          new TerminateInstancesCommand({ InstanceIds: [oldInstanceId] }),
        );
      } catch (e) {
        console.warn(`Failed to terminate superseded instance ${oldInstanceId}:`, e);
      }
    }

    await dynamo.send(
      new UpdateItemCommand({
        TableName: TABLE_NAME,
        Key: { runId: { S: oldRunId } },
        UpdateExpression: "SET #st = :superseded",
        ExpressionAttributeNames: { "#st": "status" },
        ExpressionAttributeValues: { ":superseded": { S: "superseded" } },
      }),
    );

    console.log(`Superseded active run ${oldRunId} (instance ${oldInstanceId ?? "none"}) for new run on ${body.branch}`);
  }

  const runId = uuidv4();
  const startedAt = new Date().toISOString();
  const testSuite = body.test_suite ?? "default";

  // Persist initial state --------------------------------------------------

  await dynamo.send(
    new PutItemCommand({
      TableName: TABLE_NAME,
      Item: {
        runId: { S: runId },
        status: { S: "launching" },
        branch: { S: body.branch },
        testSuite: { S: testSuite },
        startedAt: { S: startedAt },
        instanceId: { S: "" },
        ttl: { N: String(Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60) },
      },
    }),
  );

  // Look up last analyzed commit for this branch ---------------------------

  let lastAiCommit = "";
  try {
    const sentinel = await dynamo.send(
      new GetItemCommand({
        TableName: TABLE_NAME,
        Key: { runId: { S: `lastCommit#${body.branch}` } },
      }),
    );
    lastAiCommit = sentinel.Item?.headCommit?.S ?? "";
    if (lastAiCommit) {
      console.log(`[AI] Last analyzed commit for ${body.branch}: ${lastAiCommit}`);
    }
  } catch (err) {
    console.warn("[AI] Failed to look up last analyzed commit:", err);
  }

  // Launch EC2 instance ----------------------------------------------------

  const repoUrl = body.repo_url || DEFAULT_REPO_URL;
  const userData = buildUserData({
    REPO_URL: repoUrl,
    REPO_BRANCH: body.branch,
    TEST_SUITE: testSuite,
    RUN_ID: runId,
    S3_BUCKET,
    RESULT_QUEUE_URL,
    AWS_REGION: REGION,
    TELEGRAM_BOT_TOKEN,
    TELEGRAM_CHAT_ID,
    AI_PROVIDER: body.ai_provider ?? AI_PROVIDER_ENV,
    AI_MODEL: body.ai_model ?? AI_MODEL_ENV,
    AI_API_KEY: AI_API_KEY_ENV,
    MAIN_BRANCH: body.main_branch ?? "main",
    LAST_AI_COMMIT: lastAiCommit,
    E2E_TEST_CPF,
    E2E_TEST_PASSWORD,
    E2E_TEST_DOB,
    E2E_TEST_PHONE,
    PROJECT_SUBDIR,
    GIT_PUSH_TOKEN,
  });

  const runParams: RunInstancesCommandInput = {
    LaunchTemplate: { LaunchTemplateId: LAUNCH_TEMPLATE_ID },
    MinCount: 1,
    MaxCount: 1,
    UserData: userData,
  };

  if (body.ami_id) {
    runParams.ImageId = body.ami_id;
  }

  const runResult = await ec2.send(new RunInstancesCommand(runParams));

  const instanceId = runResult.Instances?.[0]?.InstanceId ?? "unknown";

  // Persist instanceId -----------------------------------------------------

  await dynamo.send(
    new UpdateItemCommand({
      TableName: TABLE_NAME,
      Key: { runId: { S: runId } },
      UpdateExpression: "SET instanceId = :iid",
      ExpressionAttributeValues: { ":iid": { S: instanceId } },
    }),
  );

  // Notify Telegram (best-effort) ------------------------------------------

  await sendLaunchNotification({
    runId,
    branch: body.branch,
    testSuite,
    instanceId,
  });

  return jsonResponse(201, { runId, status: "launching" });
}

// ---------------------------------------------------------------------------
// GET /agents/{runId}
// ---------------------------------------------------------------------------

async function statusHandler(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  const runId = event.pathParameters?.runId;
  if (!runId) {
    return jsonResponse(400, { message: "runId path parameter is required" });
  }

  const result = await dynamo.send(
    new GetItemCommand({
      TableName: TABLE_NAME,
      Key: { runId: { S: runId } },
    }),
  );

  if (!result.Item) {
    return jsonResponse(404, { message: "Run not found" });
  }

  const item: Record<string, string> = {};
  for (const [key, attr] of Object.entries(result.Item)) {
    if (attr.S !== undefined) item[key] = attr.S;
  }

  return jsonResponse(200, item);
}

// ---------------------------------------------------------------------------
// GET /agents/{runId}/artifacts
// ---------------------------------------------------------------------------

async function artifactsHandler(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  const runId = event.pathParameters?.runId;
  if (!runId) {
    return jsonResponse(400, { message: "runId path parameter is required" });
  }

  const record = await dynamo.send(
    new GetItemCommand({
      TableName: TABLE_NAME,
      Key: { runId: { S: runId } },
    }),
  );

  if (!record.Item) {
    return jsonResponse(404, { message: "Run not found" });
  }

  const listResult = await s3.send(
    new ListObjectsV2Command({
      Bucket: S3_BUCKET,
      Prefix: `${runId}/`,
    }),
  );

  const artifacts: { key: string; url: string }[] = [];

  for (const obj of listResult.Contents ?? []) {
    if (!obj.Key) continue;
    const url = await getSignedUrl(
      s3,
      new GetObjectCommand({ Bucket: S3_BUCKET, Key: obj.Key }),
      { expiresIn: 3600 },
    );
    artifacts.push({ key: obj.Key, url });
  }

  return jsonResponse(200, { runId, artifacts });
}

// ---------------------------------------------------------------------------
// SQS Consumer — test result reports
// ---------------------------------------------------------------------------

interface ResultMessage {
  runId: string;
  branch: string;
  testSuite: string;
  status: string;
  finishedAt: string;
  durationSeconds: number;
  s3Prefix: string;
  aiReport?: string;        // S3 URI to report.md
  selectedSuites?: string;  // comma-separated suite names
  type?: string;            // "ftl-trigger" for Firebase Test Lab messages
  appApkKey?: string;       // S3 key for app APK (ftl-trigger)
  testApkKey?: string;      // S3 key for test APK (ftl-trigger)
  headCommit?: string;      // Git HEAD SHA at build time — stored per branch for incremental AI diffs
  aiTestsBranch?: string;   // Branch where AI-generated tests were pushed
  aiTestsMrUrl?: string;    // URL of the MR/PR opened for AI-generated tests
}

export async function resultsHandler(event: SQSEvent): Promise<void> {
  for (const record of event.Records) {
    let msg: ResultMessage;
    try {
      msg = JSON.parse(record.body);
    } catch {
      console.error("Failed to parse SQS message body", record.body);
      continue;
    }

    // -----------------------------------------------------------------------
    // Firebase Test Lab trigger — starts FTL and returns immediately.
    // The timeoutHandler (every 5 min) polls FTL status and finalizes.
    // -----------------------------------------------------------------------
    if (msg.type === "ftl-trigger") {
      try {
        // Download APKs from S3
        const [appApkObj, testApkObj] = await Promise.all([
          s3.send(new GetObjectCommand({ Bucket: S3_BUCKET, Key: msg.appApkKey! })),
          s3.send(new GetObjectCommand({ Bucket: S3_BUCKET, Key: msg.testApkKey! })),
        ]);

        async function streamToBuffer(stream: NodeJS.ReadableStream): Promise<Buffer> {
          const chunks: Buffer[] = [];
          for await (const chunk of stream) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
          }
          return Buffer.concat(chunks);
        }

        const [appApkBuf, testApkBuf] = await Promise.all([
          streamToBuffer(appApkObj.Body as NodeJS.ReadableStream),
          streamToBuffer(testApkObj.Body as NodeJS.ReadableStream),
        ]);

        // Upload APKs to GCS
        const runPrefix = `runs/${msg.runId}`;
        const [appApkGcs, testApkGcs] = await Promise.all([
          uploadToGcs(GCP_SA_KEY_JSON, GCS_BUCKET, `${runPrefix}/app.apk`, appApkBuf),
          uploadToGcs(GCP_SA_KEY_JSON, GCS_BUCKET, `${runPrefix}/test.apk`, testApkBuf),
        ]);

        // Create test matrix
        const { testMatrixId } = await createTestMatrix(GCP_SA_KEY_JSON, GCP_PROJECT_ID, {
          appApkGcs,
          testApkGcs,
          deviceModel: "Pixel2.arm",
          apiLevel: "30",
          timeout: "900s",
          resultsBucket: GCS_BUCKET,
          resultsDir: `results/${msg.runId}`,
        });

        console.log(`[FTL] Created test matrix ${testMatrixId} for run ${msg.runId} — polling deferred to timeoutHandler`);

        // Save testMatrixId + metadata to DynamoDB; timeoutHandler will poll and finalize
        await dynamo.send(
          new UpdateItemCommand({
            TableName: TABLE_NAME,
            Key: { runId: { S: msg.runId } },
            UpdateExpression: "SET #st = :st, testMatrixId = :tm, ftlBranch = :br, ftlTestSuite = :ts, ftlS3Prefix = :sp, ftlHeadCommit = :hc",
            ExpressionAttributeNames: { "#st": "status" },
            ExpressionAttributeValues: {
              ":st": { S: "testing" },
              ":tm": { S: testMatrixId },
              ":br": { S: msg.branch },
              ":ts": { S: msg.testSuite ?? "default" },
              ":sp": { S: msg.s3Prefix ?? "" },
              ":hc": { S: msg.headCommit ?? "" },
            },
          }),
        );
      } catch (err) {
        console.error(`[FTL] Error starting FTL for run ${msg.runId}:`, err);
        const errorResult = JSON.stringify({
          state: "ERROR",
          passed: false,
          details: `Lambda FTL start error: ${err instanceof Error ? err.message : String(err)}`,
        }, null, 2);
        await s3.send(
          new PutObjectCommand({
            Bucket: S3_BUCKET,
            Key: `runs/${msg.runId}/ftl-results.json`,
            Body: errorResult,
            ContentType: "application/json",
          }),
        ).catch(() => {});
        await dynamo.send(
          new UpdateItemCommand({
            TableName: TABLE_NAME,
            Key: { runId: { S: msg.runId } },
            UpdateExpression: "SET #st = :st, finishedAt = :fa",
            ExpressionAttributeNames: { "#st": "status" },
            ExpressionAttributeValues: {
              ":st": { S: "ftl-error" },
              ":fa": { S: new Date().toISOString() },
            },
          }),
        ).catch(() => {});
      }
      continue;
    }

    const updateExprParts = [
      "#st = :st",
      "finishedAt = :fa",
      "durationSeconds = :ds",
      "s3Prefix = :sp",
    ];
    const updateExprValues: Record<string, { S: string }> = {
      ":st": { S: msg.status },
      ":fa": { S: msg.finishedAt },
      ":ds": { S: String(msg.durationSeconds) },
      ":sp": { S: msg.s3Prefix },
    };
    if (msg.aiTestsBranch) {
      updateExprParts.push("aiTestsBranch = :atb");
      updateExprValues[":atb"] = { S: msg.aiTestsBranch };
    }
    if (msg.aiTestsMrUrl) {
      updateExprParts.push("aiTestsMrUrl = :atm");
      updateExprValues[":atm"] = { S: msg.aiTestsMrUrl };
    }

    await dynamo.send(
      new UpdateItemCommand({
        TableName: TABLE_NAME,
        Key: { runId: { S: msg.runId } },
        UpdateExpression: "SET " + updateExprParts.join(", "),
        ExpressionAttributeNames: { "#st": "status" },
        ExpressionAttributeValues: updateExprValues,
      }),
    );

    // Store HEAD commit per branch for incremental AI diffs on next run
    if (msg.headCommit) {
      await dynamo.send(
        new PutItemCommand({
          TableName: TABLE_NAME,
          Item: {
            runId: { S: `lastCommit#${msg.branch}` },
            headCommit: { S: msg.headCommit },
            updatedAt: { S: new Date().toISOString() },
            lastRunId: { S: msg.runId },
          },
        }),
      );
    }

    await Promise.allSettled([
      sendTelegramNotification({
        runId: msg.runId,
        branch: msg.branch,
        testSuite: msg.testSuite,
        status: msg.status,
        durationSeconds: msg.durationSeconds,
        s3Prefix: msg.s3Prefix,
        aiTestsBranch: msg.aiTestsBranch,
        aiTestsMrUrl: msg.aiTestsMrUrl,
      }),
      sendGitLabComment({
        runId: msg.runId,
        branch: msg.branch,
        testSuite: msg.testSuite,
        status: msg.status,
        durationSeconds: msg.durationSeconds,
        s3Prefix: msg.s3Prefix,
      }),
    ]);
  }
}

// ---------------------------------------------------------------------------
// Timeout Safety — EventBridge scheduled trigger (every 5 min)
// ---------------------------------------------------------------------------

const TIMEOUT_MINUTES = 90;

export async function timeoutHandler(_event: ScheduledEvent): Promise<void> {
  // --- Phase 1: Poll FTL status for runs in "testing" with a testMatrixId ---
  await pollFtlRuns();

  // --- Phase 2: Time out stale runs ---
  const cutoff = new Date(
    Date.now() - TIMEOUT_MINUTES * 60 * 1000,
  ).toISOString();

  const scan = await dynamo.send(
    new ScanCommand({
      TableName: TABLE_NAME,
      FilterExpression: "#st IN (:launching, :running, :testing) AND startedAt < :cutoff",
      ExpressionAttributeNames: { "#st": "status" },
      ExpressionAttributeValues: {
        ":launching": { S: "launching" },
        ":running": { S: "running" },
        ":testing": { S: "testing" },
        ":cutoff": { S: cutoff },
      },
    }),
  );

  const staleItems = scan.Items ?? [];
  if (staleItems.length === 0) return;

  const instanceIds = staleItems
    .map((item) => item.instanceId?.S)
    .filter((id): id is string => !!id && id !== "");

  const runIds = staleItems
    .map((item) => item.runId?.S)
    .filter((id): id is string => !!id);

  if (instanceIds.length > 0) {
    await ec2.send(
      new TerminateInstancesCommand({ InstanceIds: instanceIds }),
    );
  }

  for (const item of staleItems) {
    const runId = item.runId?.S;
    if (!runId) continue;

    await dynamo.send(
      new UpdateItemCommand({
        TableName: TABLE_NAME,
        Key: { runId: { S: runId } },
        UpdateExpression: "SET #st = :timeout",
        ExpressionAttributeNames: { "#st": "status" },
        ExpressionAttributeValues: { ":timeout": { S: "timeout" } },
      }),
    );
  }

  await sendTimeoutAlert({ runIds, instanceIds });

  console.log(`Timed out ${staleItems.length} stale run(s)`);
}

// ---------------------------------------------------------------------------
// FTL Poller — checks "testing" runs with a testMatrixId (called every 5 min)
// ---------------------------------------------------------------------------

async function pollFtlRuns(): Promise<void> {
  const scan = await dynamo.send(
    new ScanCommand({
      TableName: TABLE_NAME,
      FilterExpression: "#st = :testing AND attribute_exists(testMatrixId)",
      ExpressionAttributeNames: { "#st": "status" },
      ExpressionAttributeValues: { ":testing": { S: "testing" } },
    }),
  );

  for (const item of scan.Items ?? []) {
    const runId = item.runId?.S;
    const testMatrixId = item.testMatrixId?.S;
    if (!runId || !testMatrixId) continue;

    try {
      const matrix = await getTestMatrix(GCP_SA_KEY_JSON, GCP_PROJECT_ID, testMatrixId);
      const state = matrix.state;
      console.log(`[FTL-POLL] Run ${runId} matrix ${testMatrixId}: ${state}`);

      // Still running — wait for next invocation
      if (state !== "FINISHED" && state !== "ERROR" && state !== "INVALID" && state !== "UNSUPPORTED_ENVIRONMENT") {
        continue;
      }

      // --- FTL finished — collect results ---
      const passed = matrix.outcomeSummary === "SUCCESS";
      const details = matrix.testExecutions
        ?.map((e: any) => {
          const msgs = e.testDetails?.progressMessages || [];
          const lastMsg = msgs[msgs.length - 1] || "";
          return `${e.state}/${e.outcome?.summary || matrix.outcomeSummary || "unknown"}: ${e.testDetails?.errorMessage || lastMsg || "ok"}`;
        })
        .join("; ") ?? state;

      console.log(`[FTL-POLL] Run ${runId} finished: passed=${passed} details=${details}`);

      // Write ftl-results.json to S3 (unblocks EC2 poll loop)
      const ftlResultsJson = JSON.stringify({ testMatrixId, state, passed, details }, null, 2);
      await s3.send(
        new PutObjectCommand({
          Bucket: S3_BUCKET,
          Key: `runs/${runId}/ftl-results.json`,
          Body: ftlResultsJson,
          ContentType: "application/json",
        }),
      );

      // Download FTL artifacts from GCS and mirror to S3
      const branch = item.ftlBranch?.S ?? "";
      const testSuite = item.ftlTestSuite?.S ?? "default";
      const headCommit = item.ftlHeadCommit?.S ?? "";
      try {
        const gcsPrefix = `results/${runId}/`;
        const objects = await listGcsObjects(GCP_SA_KEY_JSON, GCS_BUCKET, gcsPrefix);
        const ARTIFACT_PATTERNS = /\/(logcat|instrumentation\.results|test_result_\d+\.xml|test_cases\/.*\.xml|video\.mp4)$/;
        const artifacts = objects.filter((name) => ARTIFACT_PATTERNS.test(name));
        console.log(`[FTL-POLL] Downloading ${artifacts.length} artifacts from GCS`);

        // Prioritize video download (it's the largest and most valuable artifact)
        const videoArtifacts = artifacts.filter((n) => n.endsWith("video.mp4"));
        const otherArtifacts = artifacts.filter((n) => !n.endsWith("video.mp4"));
        const sortedArtifacts = [...videoArtifacts, ...otherArtifacts];

        let videoBuffer: Buffer | null = null;
        let videoS3Key: string | null = null;
        for (const objName of sortedArtifacts) {
          try {
            console.log(`[FTL-POLL] Downloading ${objName.replace(gcsPrefix, "")}...`);
            const buf = await downloadGcsObject(GCP_SA_KEY_JSON, GCS_BUCKET, objName);
            console.log(`[FTL-POLL] Downloaded ${objName.replace(gcsPrefix, "")} (${(buf.length / 1024 / 1024).toFixed(1)}MB)`);
            const relPath = objName.replace(gcsPrefix, "");
            const s3Key = `runs/${runId}/ftl-artifacts/${relPath}`;
            await s3.send(new PutObjectCommand({
              Bucket: S3_BUCKET,
              Key: s3Key,
              Body: buf,
            }));
            if (objName.endsWith("video.mp4")) {
              videoBuffer = buf;
              videoS3Key = s3Key;
            }
          } catch (dlErr) {
            console.warn(`[FTL-POLL] Failed to download artifact ${objName}:`, dlErr);
          }
        }

        if (videoBuffer && videoS3Key) {
          const emoji = passed ? "✅" : "❌";
          const caption = [
            `${emoji} *FTL Test Recording*`,
            `*Branch:* ${branch} | *Suite:* ${testSuite}`,
            `*Run ID:* \`${runId}\``,
          ].join("\n");

          const MAX_TELEGRAM_SIZE = 49 * 1024 * 1024; // 49MB (Telegram limit is 50MB)
          if (videoBuffer.length <= MAX_TELEGRAM_SIZE) {
            await sendTelegramVideo(videoBuffer, caption);
          } else {
            console.log(`[FTL-POLL] Video too large for Telegram (${(videoBuffer.length / 1024 / 1024).toFixed(1)}MB), sending presigned URL`);
            const videoUrl = await getSignedUrl(
              s3,
              new GetObjectCommand({ Bucket: S3_BUCKET, Key: videoS3Key }),
              { expiresIn: 7 * 24 * 3600 },
            );
            const text = [
              caption,
              "",
              `📎 Video too large for Telegram (${(videoBuffer.length / 1024 / 1024).toFixed(0)}MB)`,
              `[Download Recording](${videoUrl})`,
            ].join("\n");
            await sendTelegramMessage(text);
          }
        }
      } catch (artifactErr) {
        console.warn("[FTL-POLL] Failed to download FTL artifacts (non-fatal):", artifactErr);
      }

      // Telegram notification
      const ftlStatus = passed ? "passed" : "failed";
      await sendTelegramNotification({
        runId,
        branch,
        testSuite,
        status: `Firebase Test Lab ${ftlStatus}: ${details}`,
        durationSeconds: 0,
        s3Prefix: item.ftlS3Prefix?.S ?? "",
      });

      // Update DynamoDB
      await dynamo.send(
        new UpdateItemCommand({
          TableName: TABLE_NAME,
          Key: { runId: { S: runId } },
          UpdateExpression: "SET #st = :st, finishedAt = :fa",
          ExpressionAttributeNames: { "#st": "status" },
          ExpressionAttributeValues: {
            ":st": { S: ftlStatus },
            ":fa": { S: new Date().toISOString() },
          },
        }),
      );

      // Store HEAD commit for incremental AI diffs
      if (headCommit) {
        await dynamo.send(
          new PutItemCommand({
            TableName: TABLE_NAME,
            Item: {
              runId: { S: `lastCommit#${branch}` },
              headCommit: { S: headCommit },
              updatedAt: { S: new Date().toISOString() },
              lastRunId: { S: runId },
            },
          }),
        );
      }
    } catch (err) {
      console.error(`[FTL-POLL] Error checking run ${runId}:`, err);
    }
  }
}

// ---------------------------------------------------------------------------
// API Gateway v2 router
// ---------------------------------------------------------------------------

export async function handler(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  const routeKey = event.routeKey ?? `${event.requestContext?.http?.method} ${event.requestContext?.http?.path}`;

  switch (routeKey) {
    case "POST /agents/run":
      return dispatchHandler(event);
    case "GET /agents/{runId}":
      return statusHandler(event);
    case "GET /agents/{runId}/artifacts":
      return artifactsHandler(event);
    default:
      return jsonResponse(404, { message: "Not found" });
  }
}

export { telegramHandler } from "./telegram";
