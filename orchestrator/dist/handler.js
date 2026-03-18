"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// handler.ts
var handler_exports = {};
__export(handler_exports, {
  handler: () => handler,
  resultsHandler: () => resultsHandler,
  telegramHandler: () => telegramHandler,
  timeoutHandler: () => timeoutHandler
});
module.exports = __toCommonJS(handler_exports);
var import_client_dynamodb = require("@aws-sdk/client-dynamodb");
var import_client_ec2 = require("@aws-sdk/client-ec2");
var import_client_s3 = require("@aws-sdk/client-s3");

// ftl-client.ts
var import_https = require("https");
var import_url = require("url");
var TESTING_API = "https://testing.googleapis.com/v1";
var STORAGE_API = "https://storage.googleapis.com/upload/storage/v1";
var STORAGE_READ_API = "https://storage.googleapis.com/storage/v1";
var cachedAuth = null;
async function getAccessToken(saKeyJson) {
  if (cachedAuth && cachedAuth.expiresAt > Date.now() + 6e4) {
    return cachedAuth.accessToken;
  }
  const key = JSON.parse(saKeyJson);
  const now = Math.floor(Date.now() / 1e3);
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const claims = Buffer.from(JSON.stringify({
    iss: key.client_email,
    scope: "https://www.googleapis.com/auth/cloud-platform",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600
  })).toString("base64url");
  const { createSign } = await import("crypto");
  const sign = createSign("RSA-SHA256");
  sign.update(`${header}.${claims}`);
  const signature = sign.sign(key.private_key, "base64url");
  const jwt = `${header}.${claims}.${signature}`;
  const resp = await httpPost("https://oauth2.googleapis.com/token", {}, new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    assertion: jwt
  }).toString(), "application/x-www-form-urlencoded");
  const data = JSON.parse(resp);
  cachedAuth = { accessToken: data.access_token, expiresAt: Date.now() + data.expires_in * 1e3 };
  return cachedAuth.accessToken;
}
function httpPost(url, headers, body, contentType) {
  return new Promise((resolve, reject) => {
    const u = new import_url.URL(url);
    const req = (0, import_https.request)({
      hostname: u.hostname,
      path: u.pathname + u.search,
      method: "POST",
      headers: { ...headers, "Content-Type": contentType || "application/json" }
    }, (res) => {
      let data = "";
      res.on("data", (c) => data += c);
      res.on("end", () => res.statusCode && res.statusCode >= 400 ? reject(new Error(`HTTP ${res.statusCode}: ${data}`)) : resolve(data));
    });
    req.on("error", reject);
    req.end(body);
  });
}
function httpGet(url, headers) {
  return new Promise((resolve, reject) => {
    const u = new import_url.URL(url);
    const req = (0, import_https.request)({
      hostname: u.hostname,
      path: u.pathname + u.search,
      method: "GET",
      headers
    }, (res) => {
      let data = "";
      res.on("data", (c) => data += c);
      res.on("end", () => res.statusCode && res.statusCode >= 400 ? reject(new Error(`HTTP ${res.statusCode}: ${data}`)) : resolve(data));
    });
    req.on("error", reject);
    req.end();
  });
}
function httpGetBuffer(url, headers) {
  return new Promise((resolve, reject) => {
    const u = new import_url.URL(url);
    const req = (0, import_https.request)({
      hostname: u.hostname,
      path: u.pathname + u.search,
      method: "GET",
      headers
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => res.statusCode && res.statusCode >= 400 ? reject(new Error(`HTTP ${res.statusCode}: ${Buffer.concat(chunks).toString()}`)) : resolve(Buffer.concat(chunks)));
    });
    req.on("error", reject);
    req.end();
  });
}
async function listGcsObjects(saKeyJson, bucket, prefix) {
  const token = await getAccessToken(saKeyJson);
  const names = [];
  let pageToken = "";
  do {
    const pt = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : "";
    const resp = await httpGet(
      `${STORAGE_READ_API}/b/${bucket}/o?prefix=${encodeURIComponent(prefix)}&maxResults=200${pt}`,
      { Authorization: `Bearer ${token}` }
    );
    const data = JSON.parse(resp);
    for (const item of data.items || []) {
      names.push(item.name);
    }
    pageToken = data.nextPageToken || "";
  } while (pageToken);
  return names;
}
async function downloadGcsObject(saKeyJson, bucket, objectName) {
  const token = await getAccessToken(saKeyJson);
  return httpGetBuffer(
    `${STORAGE_READ_API}/b/${bucket}/o/${encodeURIComponent(objectName)}?alt=media`,
    { Authorization: `Bearer ${token}` }
  );
}
async function uploadToGcs(saKeyJson, bucket, objectName, data) {
  const token = await getAccessToken(saKeyJson);
  const url = `${STORAGE_API}/b/${bucket}/o?uploadType=media&name=${encodeURIComponent(objectName)}`;
  await httpPost(url, { Authorization: `Bearer ${token}` }, data, "application/vnd.android.package-archive");
  return `gs://${bucket}/${objectName}`;
}
async function createTestMatrix(saKeyJson, projectId, opts) {
  const token = await getAccessToken(saKeyJson);
  const body = {
    testSpecification: {
      androidInstrumentationTest: {
        appApk: { gcsPath: opts.appApkGcs },
        testApk: { gcsPath: opts.testApkGcs },
        orchestratorOption: "USE_ORCHESTRATOR"
      },
      testTimeout: opts.timeout || "1800s",
      disableVideoRecording: false
    },
    environmentMatrix: {
      androidDeviceList: {
        androidDevices: [{
          androidModelId: opts.deviceModel || "Pixel2",
          androidVersionId: opts.apiLevel || "30",
          locale: "en",
          orientation: "portrait"
        }]
      }
    },
    resultStorage: {
      googleCloudStorage: { gcsPath: `gs://${opts.resultsBucket}/${opts.resultsDir}/` }
    }
  };
  const resp = await httpPost(
    `${TESTING_API}/projects/${projectId}/testMatrices`,
    { Authorization: `Bearer ${token}` },
    JSON.stringify(body)
  );
  const matrix = JSON.parse(resp);
  return { testMatrixId: matrix.testMatrixId };
}
async function getTestMatrix(saKeyJson, projectId, testMatrixId) {
  const token = await getAccessToken(saKeyJson);
  const resp = await httpGet(
    `${TESTING_API}/projects/${projectId}/testMatrices/${testMatrixId}`,
    { Authorization: `Bearer ${token}` }
  );
  return JSON.parse(resp);
}

// handler.ts
var import_s3_request_presigner = require("@aws-sdk/s3-request-presigner");

// node_modules/uuid/dist/esm-node/rng.js
var import_crypto = __toESM(require("crypto"));
var rnds8Pool = new Uint8Array(256);
var poolPtr = rnds8Pool.length;
function rng() {
  if (poolPtr > rnds8Pool.length - 16) {
    import_crypto.default.randomFillSync(rnds8Pool);
    poolPtr = 0;
  }
  return rnds8Pool.slice(poolPtr, poolPtr += 16);
}

// node_modules/uuid/dist/esm-node/stringify.js
var byteToHex = [];
for (let i = 0; i < 256; ++i) {
  byteToHex.push((i + 256).toString(16).slice(1));
}
function unsafeStringify(arr, offset = 0) {
  return byteToHex[arr[offset + 0]] + byteToHex[arr[offset + 1]] + byteToHex[arr[offset + 2]] + byteToHex[arr[offset + 3]] + "-" + byteToHex[arr[offset + 4]] + byteToHex[arr[offset + 5]] + "-" + byteToHex[arr[offset + 6]] + byteToHex[arr[offset + 7]] + "-" + byteToHex[arr[offset + 8]] + byteToHex[arr[offset + 9]] + "-" + byteToHex[arr[offset + 10]] + byteToHex[arr[offset + 11]] + byteToHex[arr[offset + 12]] + byteToHex[arr[offset + 13]] + byteToHex[arr[offset + 14]] + byteToHex[arr[offset + 15]];
}

// node_modules/uuid/dist/esm-node/native.js
var import_crypto2 = __toESM(require("crypto"));
var native_default = {
  randomUUID: import_crypto2.default.randomUUID
};

// node_modules/uuid/dist/esm-node/v4.js
function v4(options, buf, offset) {
  if (native_default.randomUUID && !buf && !options) {
    return native_default.randomUUID();
  }
  options = options || {};
  const rnds = options.random || (options.rng || rng)();
  rnds[6] = rnds[6] & 15 | 64;
  rnds[8] = rnds[8] & 63 | 128;
  if (buf) {
    offset = offset || 0;
    for (let i = 0; i < 16; ++i) {
      buf[offset + i] = rnds[i];
    }
    return buf;
  }
  return unsafeStringify(rnds);
}
var v4_default = v4;

// notifications.ts
var TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN ?? "";
var TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID ?? "";
var GITLAB_API_URL = process.env.GITLAB_API_URL ?? "";
var GITLAB_API_TOKEN = process.env.GITLAB_API_TOKEN ?? "";
var GITLAB_PROJECT_ID = process.env.GITLAB_PROJECT_ID ?? "";
var S3_BUCKET = process.env.S3_BUCKET ?? "";
var COST_PER_HOUR = 0.17;
function estimateCost(durationSeconds) {
  const hours = durationSeconds / 3600;
  const cost = hours * COST_PER_HOUR;
  return `$${cost.toFixed(4)}`;
}
function formatDuration(seconds) {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}m ${s}s`;
}
function statusEmoji(status) {
  switch (status) {
    case "completed":
      return "\u2705 completed";
    case "failed":
      return "\u274C failed";
    case "timeout":
      return "\u23F0 timeout";
    default:
      return status;
  }
}
function artifactConsoleUrl(runId) {
  return `https://s3.console.aws.amazon.com/s3/buckets/${S3_BUCKET}?prefix=${runId}/`;
}
async function sendTelegramMessage(text, retries = 2) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID)
    return;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const resp = await fetch(
        `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chat_id: TELEGRAM_CHAT_ID,
            text,
            parse_mode: "Markdown",
            disable_web_page_preview: true
          })
        }
      );
      if (!resp.ok) {
        const body = await resp.text();
        console.error(`Telegram notification failed: ${resp.status} ${body}`);
      }
      return;
    } catch (err) {
      if (attempt < retries) {
        console.warn(`Telegram send attempt ${attempt + 1} failed, retrying...`);
        await new Promise((r) => setTimeout(r, 500));
        continue;
      }
      console.error("Telegram notification error:", err);
    }
  }
}
async function sendLaunchNotification(params) {
  const text = [
    `\u{1F680} *Cloud Agent Launched*`,
    "",
    `*Branch:* ${params.branch}`,
    `*Suite:* ${params.testSuite}`,
    `*Run ID:* \`${params.runId}\``,
    `*Instance:* \`${params.instanceId}\``,
    "",
    "\u23F3 Waiting for EC2 instance to boot..."
  ].join("\n");
  await sendTelegramMessage(text);
}
async function sendTelegramNotification(result) {
  const duration = formatDuration(result.durationSeconds);
  const cost = estimateCost(result.durationSeconds);
  const url = artifactConsoleUrl(result.runId);
  let text = [
    `*Cloud Agent Report \u2014 ${result.testSuite} E2E*`,
    `*Branch:* ${result.branch} | *Duration:* ${duration} | *Status:* ${statusEmoji(result.status)}`,
    `*Suite:* ${result.testSuite} | *Run ID:* \`${result.runId}\``,
    `*Estimated cost:* ${cost}`,
    "",
    `[View Artifacts](${url})`
  ].join("\n");
  if (result.aiTestsMrUrl) {
    text += `
\u{1F9EA} AI Tests MR: ${result.aiTestsMrUrl}`;
  } else if (result.aiTestsBranch) {
    text += `
\u{1F9EA} AI Tests: https://git.cubos.io/confianca/confianca-app/-/tree/${result.aiTestsBranch}`;
  }
  await sendTelegramMessage(text);
}
async function sendTelegramVideo(video, caption) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID)
    return;
  const boundary = `----FormBoundary${Date.now().toString(36)}`;
  const parts = [];
  parts.push(Buffer.from(
    `--${boundary}\r
Content-Disposition: form-data; name="chat_id"\r
\r
${TELEGRAM_CHAT_ID}\r
`
  ));
  parts.push(Buffer.from(
    `--${boundary}\r
Content-Disposition: form-data; name="caption"\r
\r
${caption}\r
`
  ));
  parts.push(Buffer.from(
    `--${boundary}\r
Content-Disposition: form-data; name="parse_mode"\r
\r
Markdown\r
`
  ));
  parts.push(Buffer.from(
    `--${boundary}\r
Content-Disposition: form-data; name="video"; filename="test-recording.mp4"\r
Content-Type: video/mp4\r
\r
`
  ));
  parts.push(video);
  parts.push(Buffer.from(`\r
--${boundary}--\r
`));
  const body = Buffer.concat(parts);
  try {
    const resp = await fetch(
      `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendVideo`,
      {
        method: "POST",
        headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
        body
      }
    );
    if (!resp.ok) {
      const text = await resp.text();
      console.error(`Telegram sendVideo failed: ${resp.status} ${text}`);
    }
  } catch (err) {
    console.error("Telegram sendVideo error:", err);
  }
}
async function sendTimeoutAlert(params) {
  const costPerInstance = estimateCost(30 * 60);
  const totalCost = estimateCost(30 * 60 * params.runIds.length);
  const text = [
    `\u{1F534} *Timeout Alert \u2014 Stale Instances Terminated*`,
    "",
    `*${params.runIds.length} run(s)* exceeded the 30-minute timeout.`,
    `*Instances:* ${params.instanceIds.map((id) => `\`${id}\``).join(", ")}`,
    `*Run IDs:* ${params.runIds.map((id) => `\`${id}\``).join(", ")}`,
    "",
    `\u{1F4B8} *Wasted cost:* ~${totalCost} (${costPerInstance} each)`
  ].join("\n");
  await sendTelegramMessage(text);
}
async function sendGitLabComment(result) {
  if (!GITLAB_API_URL || !GITLAB_API_TOKEN || !GITLAB_PROJECT_ID)
    return;
  const duration = formatDuration(result.durationSeconds);
  const url = artifactConsoleUrl(result.runId);
  const body = [
    `### Cloud Agent Report \u2014 ${result.testSuite} E2E`,
    "",
    `**Branch:** ${result.branch} | **Duration:** ${duration} | **Status:** ${result.status}`,
    "",
    "| Detail | Value |",
    "|--------|-------|",
    `| Suite | ${result.testSuite} |`,
    `| Run ID | \`${result.runId}\` |`,
    "",
    `[View Artifacts](${url})`,
    "",
    "---",
    "_Automated by Cloud Agent Orchestrator_"
  ].join("\n");
  try {
    const mrUrl = `${GITLAB_API_URL}/projects/${GITLAB_PROJECT_ID}/merge_requests?source_branch=${encodeURIComponent(result.branch)}&state=opened`;
    const mrResp = await fetch(mrUrl, {
      headers: { "PRIVATE-TOKEN": GITLAB_API_TOKEN }
    });
    if (!mrResp.ok) {
      console.error(
        `GitLab MR lookup failed: ${mrResp.status} ${mrResp.statusText}`
      );
      return;
    }
    const mrs = await mrResp.json();
    if (mrs.length === 0)
      return;
    for (const mr of mrs) {
      const noteUrl = `${GITLAB_API_URL}/projects/${GITLAB_PROJECT_ID}/merge_requests/${mr.iid}/notes`;
      const noteResp = await fetch(noteUrl, {
        method: "POST",
        headers: {
          "PRIVATE-TOKEN": GITLAB_API_TOKEN,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ body })
      });
      if (!noteResp.ok) {
        console.error(
          `GitLab comment failed for MR !${mr.iid}: ${noteResp.status} ${noteResp.statusText}`
        );
      }
    }
  } catch (err) {
    console.error("GitLab notification error:", err);
  }
}

// telegram.ts
var import_node_crypto = __toESM(require("node:crypto"));
var ORCHESTRATOR_URL = process.env.ORCHESTRATOR_URL;
var AGENT_API_TOKEN = process.env.AGENT_API_TOKEN;
var TELEGRAM_BOT_TOKEN2 = process.env.TELEGRAM_BOT_TOKEN;
var TELEGRAM_WEBHOOK_SECRET = process.env.TELEGRAM_WEBHOOK_SECRET ?? "";
function jsonResponse(statusCode, body) {
  return {
    statusCode,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  };
}
function verifyWebhookSecret(event) {
  if (!TELEGRAM_WEBHOOK_SECRET)
    return true;
  const token = event.headers["x-telegram-bot-api-secret-token"] ?? "";
  return import_node_crypto.default.timingSafeEqual(
    Buffer.from(token),
    Buffer.from(TELEGRAM_WEBHOOK_SECRET)
  );
}
async function sendTelegramReply(chatId, text) {
  await fetch(
    `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN2}/sendMessage`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        parse_mode: "Markdown"
      })
    }
  );
}
async function telegramHandler(event) {
  if (!verifyWebhookSecret(event)) {
    return jsonResponse(401, { message: "Invalid webhook secret" });
  }
  const rawBody = event.isBase64Encoded ? Buffer.from(event.body ?? "", "base64").toString("utf-8") : event.body ?? "";
  let update;
  try {
    update = JSON.parse(rawBody);
  } catch {
    return jsonResponse(400, { message: "Invalid JSON" });
  }
  const message = update.message;
  if (!message?.text) {
    return jsonResponse(200, { ok: true });
  }
  const chatId = message.chat.id;
  const text = message.text.trim();
  if (!text.startsWith("/test")) {
    return jsonResponse(200, { ok: true });
  }
  const parts = text.split(/\s+/).filter(Boolean);
  const branch = parts[1] || "develop";
  const suite = parts[2] || "all";
  let runId;
  try {
    const response = await fetch(`${ORCHESTRATOR_URL}/agents/run`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${AGENT_API_TOKEN}`
      },
      body: JSON.stringify({
        branch,
        test_suite: suite
      })
    });
    if (!response.ok) {
      const errorBody = await response.text();
      console.error("Orchestrator API error", response.status, errorBody);
      await sendTelegramReply(
        chatId,
        `Failed to launch agent (HTTP ${response.status}). Please try again or check the orchestrator logs.`
      );
      return jsonResponse(200, { ok: true });
    }
    const result = await response.json();
    runId = result.runId;
  } catch (err) {
    console.error("Failed to call orchestrator API", err);
    await sendTelegramReply(
      chatId,
      "Failed to reach the orchestrator API. Please try again later."
    );
    return jsonResponse(200, { ok: true });
  }
  await sendTelegramReply(
    chatId,
    [
      "\u{1F680} *Cloud Agent launched\\!*",
      `*Branch:* ${branch}`,
      `*Suite:* ${suite}`,
      `*Run ID:* \`${runId}\``,
      "",
      "Results will be posted when complete."
    ].join("\n")
  );
  return jsonResponse(200, { ok: true });
}

// handler.ts
var TABLE_NAME = process.env.TABLE_NAME;
var LAUNCH_TEMPLATE_ID = process.env.LAUNCH_TEMPLATE_ID;
var SUBNET_ID = process.env.SUBNET_ID;
var S3_BUCKET2 = process.env.S3_BUCKET;
var REGION = process.env.AWS_REGION ?? "us-east-1";
var AGENT_API_TOKEN2 = process.env.AGENT_API_TOKEN;
var RESULT_QUEUE_URL = process.env.RESULT_QUEUE_URL ?? "";
var DEFAULT_REPO_URL = process.env.REPO_URL ?? "";
var TELEGRAM_BOT_TOKEN3 = process.env.TELEGRAM_BOT_TOKEN ?? "";
var TELEGRAM_CHAT_ID2 = process.env.TELEGRAM_CHAT_ID ?? "";
var AI_PROVIDER_ENV = process.env.AI_PROVIDER ?? "claude";
var AI_MODEL_ENV = process.env.AI_MODEL ?? "claude-sonnet-4-6";
var AI_API_KEY_ENV = process.env.AI_API_KEY ?? "";
var E2E_TEST_CPF = process.env.E2E_TEST_CPF ?? "";
var E2E_TEST_PASSWORD = process.env.E2E_TEST_PASSWORD ?? "";
var E2E_TEST_DOB = process.env.E2E_TEST_DOB ?? "";
var E2E_TEST_PHONE = process.env.E2E_TEST_PHONE ?? "";
var PROJECT_SUBDIR = process.env.PROJECT_SUBDIR ?? "";
var GIT_PUSH_TOKEN = process.env.GIT_PUSH_TOKEN ?? "";
var GCP_SA_KEY_JSON_RAW = process.env.GCP_SA_KEY_JSON || "";
var GCP_SA_KEY_JSON = GCP_SA_KEY_JSON_RAW ? Buffer.from(GCP_SA_KEY_JSON_RAW, "base64").toString("utf-8") : "";
var GCP_PROJECT_ID = process.env.GCP_PROJECT_ID || "";
var GCS_BUCKET = process.env.GCS_BUCKET || "";
var dynamo = new import_client_dynamodb.DynamoDBClient({ region: REGION });
var ec2 = new import_client_ec2.EC2Client({ region: REGION });
var s3 = new import_client_s3.S3Client({ region: REGION });
function jsonResponse2(statusCode, body) {
  return {
    statusCode,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  };
}
function authorize(event) {
  const header = event.headers?.authorization ?? "";
  return header === `Bearer ${AGENT_API_TOKEN2}`;
}
function buildUserData(params) {
  const envExports = Object.entries(params).map(([k, v]) => `export ${k}="${v}"`).join("\n");
  const lines = [
    "#!/bin/sh",
    "# Re-exec under bash for pipefail support",
    'if [ -z "$BASH_VERSION" ]; then exec /bin/bash "$0" "$@"; fi',
    "set -euo pipefail",
    "exec > /var/log/cloud-agent-userdata.log 2>&1",
    "",
    envExports,
    "",
    `s3log() { aws s3 cp - "s3://${S3_BUCKET2}/runs/\${RUN_ID}/userdata.log" --region "\${AWS_REGION}" < /var/log/cloud-agent-userdata.log 2>/dev/null || true; }`,
    "trap s3log EXIT",
    "",
    "echo '=== userdata started ==='",
    'echo "RUN_ID=${RUN_ID} REPO_URL=${REPO_URL%%@*}(redacted)"',
    "",
    "# Install agent-runner-ftl if not pre-baked",
    "if [ ! -f /usr/local/bin/agent-runner-ftl.sh ]; then",
    "  echo 'Waiting for dpkg lock (unattended-upgrades)...'",
    '  for i in $(seq 1 30); do fuser /var/lib/dpkg/lock-frontend >/dev/null 2>&1 || break; echo "  lock held, waiting ($i/30)..."; sleep 10; done',
    "  echo 'Installing dependencies...'",
    "  apt-get update -qq && apt-get install -y awscli git curl jq unzip nodejs",
    "  curl -fsSL https://github.com/mikefarah/yq/releases/latest/download/yq_linux_amd64 -o /usr/local/bin/yq && chmod +x /usr/local/bin/yq",
    `  aws s3 cp s3://${S3_BUCKET2}/bootstrap/agent-runner-ftl.sh /usr/local/bin/agent-runner-ftl.sh`,
    "  chmod +x /usr/local/bin/agent-runner-ftl.sh",
    `  aws s3 cp s3://${S3_BUCKET2}/bootstrap/ai-analyzer.js /usr/local/bin/ai-analyzer.js`,
    `  aws s3 sync s3://${S3_BUCKET2}/bootstrap/prompts/ /usr/local/bin/prompts/`,
    "fi",
    "",
    "echo 'Launching agent-runner-ftl.sh...'",
    "s3log",
    "exec /usr/local/bin/agent-runner-ftl.sh"
  ];
  return Buffer.from(lines.join("\n")).toString("base64");
}
async function dispatchHandler(event) {
  if (!authorize(event)) {
    return jsonResponse2(401, { message: "Unauthorized" });
  }
  let body;
  try {
    body = JSON.parse(event.body ?? "{}");
  } catch {
    return jsonResponse2(400, { message: "Invalid JSON body" });
  }
  if (!body.branch) {
    return jsonResponse2(400, { message: "branch is required" });
  }
  const MAX_CONCURRENT = 1;
  const STALE_LAUNCHING_MINUTES = 15;
  const activeScan = await dynamo.send(
    new import_client_dynamodb.ScanCommand({
      TableName: TABLE_NAME,
      FilterExpression: "#st IN (:launching, :running)",
      ExpressionAttributeNames: { "#st": "status" },
      ExpressionAttributeValues: {
        ":launching": { S: "launching" },
        ":running": { S: "running" }
      }
    })
  );
  const activeItems = activeScan.Items ?? [];
  const staleCutoff = new Date(
    Date.now() - STALE_LAUNCHING_MINUTES * 60 * 1e3
  ).toISOString();
  const staleRuns = activeItems.filter(
    (item) => item.status?.S === "launching" && item.startedAt?.S && item.startedAt.S < staleCutoff
  );
  for (const item of staleRuns) {
    const staleRunId = item.runId?.S;
    const staleInstanceId = item.instanceId?.S;
    if (!staleRunId)
      continue;
    if (staleInstanceId) {
      try {
        await ec2.send(
          new import_client_ec2.TerminateInstancesCommand({ InstanceIds: [staleInstanceId] })
        );
      } catch (e) {
        console.warn(`Failed to terminate stale instance ${staleInstanceId}:`, e);
      }
    }
    await dynamo.send(
      new import_client_dynamodb.UpdateItemCommand({
        TableName: TABLE_NAME,
        Key: { runId: { S: staleRunId } },
        UpdateExpression: "SET #st = :timeout",
        ExpressionAttributeNames: { "#st": "status" },
        ExpressionAttributeValues: { ":timeout": { S: "timeout" } }
      })
    );
    console.log(`Auto-terminated stale launching run ${staleRunId} (>${STALE_LAUNCHING_MINUTES}min)`);
  }
  const activeCount = activeItems.length - staleRuns.length;
  const activeRuns = activeItems.filter(
    (item) => !staleRuns.includes(item)
  );
  for (const item of activeRuns) {
    const oldRunId = item.runId?.S;
    const oldInstanceId = item.instanceId?.S;
    if (!oldRunId)
      continue;
    if (oldInstanceId && oldInstanceId !== "") {
      try {
        await ec2.send(
          new import_client_ec2.TerminateInstancesCommand({ InstanceIds: [oldInstanceId] })
        );
      } catch (e) {
        console.warn(`Failed to terminate superseded instance ${oldInstanceId}:`, e);
      }
    }
    await dynamo.send(
      new import_client_dynamodb.UpdateItemCommand({
        TableName: TABLE_NAME,
        Key: { runId: { S: oldRunId } },
        UpdateExpression: "SET #st = :superseded",
        ExpressionAttributeNames: { "#st": "status" },
        ExpressionAttributeValues: { ":superseded": { S: "superseded" } }
      })
    );
    console.log(`Superseded active run ${oldRunId} (instance ${oldInstanceId ?? "none"}) for new run on ${body.branch}`);
  }
  const runId = v4_default();
  const startedAt = (/* @__PURE__ */ new Date()).toISOString();
  const testSuite = body.test_suite ?? "default";
  await dynamo.send(
    new import_client_dynamodb.PutItemCommand({
      TableName: TABLE_NAME,
      Item: {
        runId: { S: runId },
        status: { S: "launching" },
        branch: { S: body.branch },
        testSuite: { S: testSuite },
        startedAt: { S: startedAt },
        instanceId: { S: "" },
        ttl: { N: String(Math.floor(Date.now() / 1e3) + 7 * 24 * 60 * 60) }
      }
    })
  );
  let lastAiCommit = "";
  try {
    const sentinel = await dynamo.send(
      new import_client_dynamodb.GetItemCommand({
        TableName: TABLE_NAME,
        Key: { runId: { S: `lastCommit#${body.branch}` } }
      })
    );
    lastAiCommit = sentinel.Item?.headCommit?.S ?? "";
    if (lastAiCommit) {
      console.log(`[AI] Last analyzed commit for ${body.branch}: ${lastAiCommit}`);
    }
  } catch (err) {
    console.warn("[AI] Failed to look up last analyzed commit:", err);
  }
  const repoUrl = body.repo_url || DEFAULT_REPO_URL;
  const userData = buildUserData({
    REPO_URL: repoUrl,
    REPO_BRANCH: body.branch,
    TEST_SUITE: testSuite,
    RUN_ID: runId,
    S3_BUCKET: S3_BUCKET2,
    RESULT_QUEUE_URL,
    AWS_REGION: REGION,
    TELEGRAM_BOT_TOKEN: TELEGRAM_BOT_TOKEN3,
    TELEGRAM_CHAT_ID: TELEGRAM_CHAT_ID2,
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
    GIT_PUSH_TOKEN
  });
  const runParams = {
    LaunchTemplate: { LaunchTemplateId: LAUNCH_TEMPLATE_ID },
    MinCount: 1,
    MaxCount: 1,
    UserData: userData
  };
  if (body.ami_id) {
    runParams.ImageId = body.ami_id;
  }
  const runResult = await ec2.send(new import_client_ec2.RunInstancesCommand(runParams));
  const instanceId = runResult.Instances?.[0]?.InstanceId ?? "unknown";
  await dynamo.send(
    new import_client_dynamodb.UpdateItemCommand({
      TableName: TABLE_NAME,
      Key: { runId: { S: runId } },
      UpdateExpression: "SET instanceId = :iid",
      ExpressionAttributeValues: { ":iid": { S: instanceId } }
    })
  );
  await sendLaunchNotification({
    runId,
    branch: body.branch,
    testSuite,
    instanceId
  });
  return jsonResponse2(201, { runId, status: "launching" });
}
async function statusHandler(event) {
  const runId = event.pathParameters?.runId;
  if (!runId) {
    return jsonResponse2(400, { message: "runId path parameter is required" });
  }
  const result = await dynamo.send(
    new import_client_dynamodb.GetItemCommand({
      TableName: TABLE_NAME,
      Key: { runId: { S: runId } }
    })
  );
  if (!result.Item) {
    return jsonResponse2(404, { message: "Run not found" });
  }
  const item = {};
  for (const [key, attr] of Object.entries(result.Item)) {
    if (attr.S !== void 0)
      item[key] = attr.S;
  }
  return jsonResponse2(200, item);
}
async function artifactsHandler(event) {
  const runId = event.pathParameters?.runId;
  if (!runId) {
    return jsonResponse2(400, { message: "runId path parameter is required" });
  }
  const record = await dynamo.send(
    new import_client_dynamodb.GetItemCommand({
      TableName: TABLE_NAME,
      Key: { runId: { S: runId } }
    })
  );
  if (!record.Item) {
    return jsonResponse2(404, { message: "Run not found" });
  }
  const listResult = await s3.send(
    new import_client_s3.ListObjectsV2Command({
      Bucket: S3_BUCKET2,
      Prefix: `${runId}/`
    })
  );
  const artifacts = [];
  for (const obj of listResult.Contents ?? []) {
    if (!obj.Key)
      continue;
    const url = await (0, import_s3_request_presigner.getSignedUrl)(
      s3,
      new import_client_s3.GetObjectCommand({ Bucket: S3_BUCKET2, Key: obj.Key }),
      { expiresIn: 3600 }
    );
    artifacts.push({ key: obj.Key, url });
  }
  return jsonResponse2(200, { runId, artifacts });
}
async function resultsHandler(event) {
  for (const record of event.Records) {
    let msg;
    try {
      msg = JSON.parse(record.body);
    } catch {
      console.error("Failed to parse SQS message body", record.body);
      continue;
    }
    if (msg.type === "ftl-trigger") {
      try {
        const [appApkObj, testApkObj] = await Promise.all([
          s3.send(new import_client_s3.GetObjectCommand({ Bucket: S3_BUCKET2, Key: msg.appApkKey })),
          s3.send(new import_client_s3.GetObjectCommand({ Bucket: S3_BUCKET2, Key: msg.testApkKey }))
        ]);
        async function streamToBuffer(stream) {
          const chunks = [];
          for await (const chunk of stream) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          }
          return Buffer.concat(chunks);
        }
        const [appApkBuf, testApkBuf] = await Promise.all([
          streamToBuffer(appApkObj.Body),
          streamToBuffer(testApkObj.Body)
        ]);
        const runPrefix = `runs/${msg.runId}`;
        const [appApkGcs, testApkGcs] = await Promise.all([
          uploadToGcs(GCP_SA_KEY_JSON, GCS_BUCKET, `${runPrefix}/app.apk`, appApkBuf),
          uploadToGcs(GCP_SA_KEY_JSON, GCS_BUCKET, `${runPrefix}/test.apk`, testApkBuf)
        ]);
        const { testMatrixId } = await createTestMatrix(GCP_SA_KEY_JSON, GCP_PROJECT_ID, {
          appApkGcs,
          testApkGcs,
          deviceModel: "Pixel2.arm",
          apiLevel: "30",
          timeout: "900s",
          resultsBucket: GCS_BUCKET,
          resultsDir: `results/${msg.runId}`
        });
        console.log(`[FTL] Created test matrix ${testMatrixId} for run ${msg.runId} \u2014 polling deferred to timeoutHandler`);
        await dynamo.send(
          new import_client_dynamodb.UpdateItemCommand({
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
              ":hc": { S: msg.headCommit ?? "" }
            }
          })
        );
      } catch (err) {
        console.error(`[FTL] Error starting FTL for run ${msg.runId}:`, err);
        const errorResult = JSON.stringify({
          state: "ERROR",
          passed: false,
          details: `Lambda FTL start error: ${err instanceof Error ? err.message : String(err)}`
        }, null, 2);
        await s3.send(
          new import_client_s3.PutObjectCommand({
            Bucket: S3_BUCKET2,
            Key: `runs/${msg.runId}/ftl-results.json`,
            Body: errorResult,
            ContentType: "application/json"
          })
        ).catch(() => {
        });
        await dynamo.send(
          new import_client_dynamodb.UpdateItemCommand({
            TableName: TABLE_NAME,
            Key: { runId: { S: msg.runId } },
            UpdateExpression: "SET #st = :st, finishedAt = :fa",
            ExpressionAttributeNames: { "#st": "status" },
            ExpressionAttributeValues: {
              ":st": { S: "ftl-error" },
              ":fa": { S: (/* @__PURE__ */ new Date()).toISOString() }
            }
          })
        ).catch(() => {
        });
      }
      continue;
    }
    const updateExprParts = [
      "#st = :st",
      "finishedAt = :fa",
      "durationSeconds = :ds",
      "s3Prefix = :sp"
    ];
    const updateExprValues = {
      ":st": { S: msg.status },
      ":fa": { S: msg.finishedAt },
      ":ds": { S: String(msg.durationSeconds) },
      ":sp": { S: msg.s3Prefix }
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
      new import_client_dynamodb.UpdateItemCommand({
        TableName: TABLE_NAME,
        Key: { runId: { S: msg.runId } },
        UpdateExpression: "SET " + updateExprParts.join(", "),
        ExpressionAttributeNames: { "#st": "status" },
        ExpressionAttributeValues: updateExprValues
      })
    );
    if (msg.headCommit) {
      await dynamo.send(
        new import_client_dynamodb.PutItemCommand({
          TableName: TABLE_NAME,
          Item: {
            runId: { S: `lastCommit#${msg.branch}` },
            headCommit: { S: msg.headCommit },
            updatedAt: { S: (/* @__PURE__ */ new Date()).toISOString() },
            lastRunId: { S: msg.runId }
          }
        })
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
        aiTestsMrUrl: msg.aiTestsMrUrl
      }),
      sendGitLabComment({
        runId: msg.runId,
        branch: msg.branch,
        testSuite: msg.testSuite,
        status: msg.status,
        durationSeconds: msg.durationSeconds,
        s3Prefix: msg.s3Prefix
      })
    ]);
  }
}
var TIMEOUT_MINUTES = 90;
async function timeoutHandler(_event) {
  await pollFtlRuns();
  const cutoff = new Date(
    Date.now() - TIMEOUT_MINUTES * 60 * 1e3
  ).toISOString();
  const scan = await dynamo.send(
    new import_client_dynamodb.ScanCommand({
      TableName: TABLE_NAME,
      FilterExpression: "#st IN (:launching, :running, :testing) AND startedAt < :cutoff",
      ExpressionAttributeNames: { "#st": "status" },
      ExpressionAttributeValues: {
        ":launching": { S: "launching" },
        ":running": { S: "running" },
        ":testing": { S: "testing" },
        ":cutoff": { S: cutoff }
      }
    })
  );
  const staleItems = scan.Items ?? [];
  if (staleItems.length === 0)
    return;
  const instanceIds = staleItems.map((item) => item.instanceId?.S).filter((id) => !!id && id !== "");
  const runIds = staleItems.map((item) => item.runId?.S).filter((id) => !!id);
  if (instanceIds.length > 0) {
    await ec2.send(
      new import_client_ec2.TerminateInstancesCommand({ InstanceIds: instanceIds })
    );
  }
  for (const item of staleItems) {
    const runId = item.runId?.S;
    if (!runId)
      continue;
    await dynamo.send(
      new import_client_dynamodb.UpdateItemCommand({
        TableName: TABLE_NAME,
        Key: { runId: { S: runId } },
        UpdateExpression: "SET #st = :timeout",
        ExpressionAttributeNames: { "#st": "status" },
        ExpressionAttributeValues: { ":timeout": { S: "timeout" } }
      })
    );
  }
  await sendTimeoutAlert({ runIds, instanceIds });
  console.log(`Timed out ${staleItems.length} stale run(s)`);
}
async function pollFtlRuns() {
  const scan = await dynamo.send(
    new import_client_dynamodb.ScanCommand({
      TableName: TABLE_NAME,
      FilterExpression: "#st = :testing AND attribute_exists(testMatrixId)",
      ExpressionAttributeNames: { "#st": "status" },
      ExpressionAttributeValues: { ":testing": { S: "testing" } }
    })
  );
  for (const item of scan.Items ?? []) {
    const runId = item.runId?.S;
    const testMatrixId = item.testMatrixId?.S;
    if (!runId || !testMatrixId)
      continue;
    try {
      const matrix = await getTestMatrix(GCP_SA_KEY_JSON, GCP_PROJECT_ID, testMatrixId);
      const state = matrix.state;
      console.log(`[FTL-POLL] Run ${runId} matrix ${testMatrixId}: ${state}`);
      if (state !== "FINISHED" && state !== "ERROR" && state !== "INVALID" && state !== "UNSUPPORTED_ENVIRONMENT") {
        continue;
      }
      const passed = matrix.outcomeSummary === "SUCCESS";
      const details = matrix.testExecutions?.map((e) => {
        const msgs = e.testDetails?.progressMessages || [];
        const lastMsg = msgs[msgs.length - 1] || "";
        return `${e.state}/${e.outcome?.summary || matrix.outcomeSummary || "unknown"}: ${e.testDetails?.errorMessage || lastMsg || "ok"}`;
      }).join("; ") ?? state;
      console.log(`[FTL-POLL] Run ${runId} finished: passed=${passed} details=${details}`);
      const ftlResultsJson = JSON.stringify({ testMatrixId, state, passed, details }, null, 2);
      await s3.send(
        new import_client_s3.PutObjectCommand({
          Bucket: S3_BUCKET2,
          Key: `runs/${runId}/ftl-results.json`,
          Body: ftlResultsJson,
          ContentType: "application/json"
        })
      );
      const branch = item.ftlBranch?.S ?? "";
      const testSuite = item.ftlTestSuite?.S ?? "default";
      const headCommit = item.ftlHeadCommit?.S ?? "";
      try {
        const gcsPrefix = `results/${runId}/`;
        const objects = await listGcsObjects(GCP_SA_KEY_JSON, GCS_BUCKET, gcsPrefix);
        const ARTIFACT_PATTERNS = /\/(logcat|instrumentation\.results|test_result_\d+\.xml|test_cases\/.*\.xml|video\.mp4)$/;
        const artifacts = objects.filter((name) => ARTIFACT_PATTERNS.test(name));
        console.log(`[FTL-POLL] Downloading ${artifacts.length} artifacts from GCS`);
        const videoArtifacts = artifacts.filter((n) => n.endsWith("video.mp4"));
        const otherArtifacts = artifacts.filter((n) => !n.endsWith("video.mp4"));
        const sortedArtifacts = [...videoArtifacts, ...otherArtifacts];
        let videoBuffer = null;
        let videoS3Key = null;
        for (const objName of sortedArtifacts) {
          try {
            console.log(`[FTL-POLL] Downloading ${objName.replace(gcsPrefix, "")}...`);
            const buf = await downloadGcsObject(GCP_SA_KEY_JSON, GCS_BUCKET, objName);
            console.log(`[FTL-POLL] Downloaded ${objName.replace(gcsPrefix, "")} (${(buf.length / 1024 / 1024).toFixed(1)}MB)`);
            const relPath = objName.replace(gcsPrefix, "");
            const s3Key = `runs/${runId}/ftl-artifacts/${relPath}`;
            await s3.send(new import_client_s3.PutObjectCommand({
              Bucket: S3_BUCKET2,
              Key: s3Key,
              Body: buf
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
          const emoji = passed ? "\u2705" : "\u274C";
          const caption = [
            `${emoji} *FTL Test Recording*`,
            `*Branch:* ${branch} | *Suite:* ${testSuite}`,
            `*Run ID:* \`${runId}\``
          ].join("\n");
          const MAX_TELEGRAM_SIZE = 49 * 1024 * 1024;
          if (videoBuffer.length <= MAX_TELEGRAM_SIZE) {
            await sendTelegramVideo(videoBuffer, caption);
          } else {
            console.log(`[FTL-POLL] Video too large for Telegram (${(videoBuffer.length / 1024 / 1024).toFixed(1)}MB), sending presigned URL`);
            const videoUrl = await (0, import_s3_request_presigner.getSignedUrl)(
              s3,
              new import_client_s3.GetObjectCommand({ Bucket: S3_BUCKET2, Key: videoS3Key }),
              { expiresIn: 7 * 24 * 3600 }
            );
            const text = [
              caption,
              "",
              `\u{1F4CE} Video too large for Telegram (${(videoBuffer.length / 1024 / 1024).toFixed(0)}MB)`,
              `[Download Recording](${videoUrl})`
            ].join("\n");
            await sendTelegramMessage(text);
          }
        }
      } catch (artifactErr) {
        console.warn("[FTL-POLL] Failed to download FTL artifacts (non-fatal):", artifactErr);
      }
      const ftlStatus = passed ? "passed" : "failed";
      await sendTelegramNotification({
        runId,
        branch,
        testSuite,
        status: `Firebase Test Lab ${ftlStatus}: ${details}`,
        durationSeconds: 0,
        s3Prefix: item.ftlS3Prefix?.S ?? ""
      });
      await dynamo.send(
        new import_client_dynamodb.UpdateItemCommand({
          TableName: TABLE_NAME,
          Key: { runId: { S: runId } },
          UpdateExpression: "SET #st = :st, finishedAt = :fa",
          ExpressionAttributeNames: { "#st": "status" },
          ExpressionAttributeValues: {
            ":st": { S: ftlStatus },
            ":fa": { S: (/* @__PURE__ */ new Date()).toISOString() }
          }
        })
      );
      if (headCommit) {
        await dynamo.send(
          new import_client_dynamodb.PutItemCommand({
            TableName: TABLE_NAME,
            Item: {
              runId: { S: `lastCommit#${branch}` },
              headCommit: { S: headCommit },
              updatedAt: { S: (/* @__PURE__ */ new Date()).toISOString() },
              lastRunId: { S: runId }
            }
          })
        );
      }
    } catch (err) {
      console.error(`[FTL-POLL] Error checking run ${runId}:`, err);
    }
  }
}
async function handler(event) {
  const routeKey = event.routeKey ?? `${event.requestContext?.http?.method} ${event.requestContext?.http?.path}`;
  switch (routeKey) {
    case "POST /agents/run":
      return dispatchHandler(event);
    case "GET /agents/{runId}":
      return statusHandler(event);
    case "GET /agents/{runId}/artifacts":
      return artifactsHandler(event);
    default:
      return jsonResponse2(404, { message: "Not found" });
  }
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  handler,
  resultsHandler,
  telegramHandler,
  timeoutHandler
});
