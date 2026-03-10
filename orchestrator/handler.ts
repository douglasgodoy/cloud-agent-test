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
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { v4 as uuidv4 } from "uuid";
import {
  sendTelegramNotification,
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
  // If agent-runner.sh is pre-installed (Packer AMI), just set env and exec.
  // If using a bare Ubuntu AMI, bootstrap by downloading the setup script first.
  const lines = [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    "exec > /var/log/cloud-agent-userdata.log 2>&1",
    "",
    ...Object.entries(params).map(([k, v]) => `export ${k}="${v}"`),
    "",
    "# Install agent-runner if not pre-baked",
    "if [ ! -f /usr/local/bin/agent-runner.sh ]; then",
    "  apt-get update -qq && apt-get install -y awscli git curl jq unzip xvfb ffmpeg",
    "  curl -fsSL https://github.com/mikefarah/yq/releases/latest/download/yq_linux_amd64 -o /usr/local/bin/yq && chmod +x /usr/local/bin/yq",
    `  aws s3 cp s3://${S3_BUCKET}/bootstrap/agent-runner.sh /usr/local/bin/agent-runner.sh`,
    "  chmod +x /usr/local/bin/agent-runner.sh",
    `  aws s3 cp s3://${S3_BUCKET}/bootstrap/ai-analyzer.js /usr/local/bin/ai-analyzer.js`,
    `  aws s3 sync s3://${S3_BUCKET}/bootstrap/prompts/ /usr/local/bin/prompts/`,
    `  aws s3 cp s3://${S3_BUCKET}/bootstrap/setup-android.sh /usr/local/bin/setup-android.sh`,
    "  chmod +x /usr/local/bin/setup-android.sh",
    "  /usr/local/bin/setup-android.sh 2>&1 | tee /var/log/setup-android.log || true",
    "fi",
    "",
    "exec /usr/local/bin/agent-runner.sh",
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

  const MAX_CONCURRENT = 3;
  const activeScan = await dynamo.send(
    new ScanCommand({
      TableName: TABLE_NAME,
      FilterExpression: "#st = :launching",
      ExpressionAttributeNames: { "#st": "status" },
      ExpressionAttributeValues: { ":launching": { S: "launching" } },
      Select: "COUNT",
    }),
  );

  const activeCount = activeScan.Count ?? 0;

  if (activeCount >= MAX_CONCURRENT) {
    return jsonResponse(429, {
      message: `Too many active runs (${activeCount}/${MAX_CONCURRENT}). Wait for current runs to finish.`,
    });
  }

  if (activeCount > 0) {
    await sendConcurrencyWarning({
      activeCount,
      branch: body.branch,
      testSuite: body.test_suite ?? "default",
    });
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
      },
    }),
  );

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
  });

  const runParams: RunInstancesCommandInput = {
    LaunchTemplate: { LaunchTemplateId: LAUNCH_TEMPLATE_ID },
    MinCount: 1,
    MaxCount: 1,
    SubnetId: SUBNET_ID,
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

    await dynamo.send(
      new UpdateItemCommand({
        TableName: TABLE_NAME,
        Key: { runId: { S: msg.runId } },
        UpdateExpression:
          "SET #st = :st, finishedAt = :fa, durationSeconds = :ds, s3Prefix = :sp",
        ExpressionAttributeNames: { "#st": "status" },
        ExpressionAttributeValues: {
          ":st": { S: msg.status },
          ":fa": { S: msg.finishedAt },
          ":ds": { S: String(msg.durationSeconds) },
          ":sp": { S: msg.s3Prefix },
        },
      }),
    );

    await Promise.allSettled([
      sendTelegramNotification({
        runId: msg.runId,
        branch: msg.branch,
        testSuite: msg.testSuite,
        status: msg.status,
        durationSeconds: msg.durationSeconds,
        s3Prefix: msg.s3Prefix,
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

const TIMEOUT_MINUTES = 30;

export async function timeoutHandler(_event: ScheduledEvent): Promise<void> {
  const cutoff = new Date(
    Date.now() - TIMEOUT_MINUTES * 60 * 1000,
  ).toISOString();

  const scan = await dynamo.send(
    new ScanCommand({
      TableName: TABLE_NAME,
      FilterExpression: "#st = :launching AND startedAt < :cutoff",
      ExpressionAttributeNames: { "#st": "status" },
      ExpressionAttributeValues: {
        ":launching": { S: "launching" },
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
