// orchestrator/ftl-client.ts
import { request } from "https";
import { URL } from "url";

const TESTING_API = "https://testing.googleapis.com/v1";
const STORAGE_API = "https://storage.googleapis.com/upload/storage/v1";
const STORAGE_READ_API = "https://storage.googleapis.com/storage/v1";

interface GcpAuth {
  accessToken: string;
  expiresAt: number;
}

let cachedAuth: GcpAuth | null = null;

// JWT-based auth for service account (no external deps)
async function getAccessToken(saKeyJson: string): Promise<string> {
  if (cachedAuth && cachedAuth.expiresAt > Date.now() + 60_000) {
    return cachedAuth.accessToken;
  }

  const key = JSON.parse(saKeyJson);
  const now = Math.floor(Date.now() / 1000);

  // Build JWT header + claims
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const claims = Buffer.from(JSON.stringify({
    iss: key.client_email,
    scope: "https://www.googleapis.com/auth/cloud-platform",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  })).toString("base64url");

  const { createSign } = await import("crypto");
  const sign = createSign("RSA-SHA256");
  sign.update(`${header}.${claims}`);
  const signature = sign.sign(key.private_key, "base64url");

  const jwt = `${header}.${claims}.${signature}`;

  // Exchange JWT for access token
  const resp = await httpPost("https://oauth2.googleapis.com/token", {}, new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    assertion: jwt,
  }).toString(), "application/x-www-form-urlencoded");

  const data = JSON.parse(resp);
  cachedAuth = { accessToken: data.access_token, expiresAt: Date.now() + data.expires_in * 1000 };
  return cachedAuth.accessToken;
}

function httpPost(url: string, headers: Record<string, string>, body: string | Buffer, contentType?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = request({
      hostname: u.hostname,
      path: u.pathname + u.search,
      method: "POST",
      headers: { ...headers, "Content-Type": contentType || "application/json" },
    }, (res) => {
      let data = "";
      res.on("data", (c) => data += c);
      res.on("end", () => res.statusCode && res.statusCode >= 400 ? reject(new Error(`HTTP ${res.statusCode}: ${data}`)) : resolve(data));
    });
    req.on("error", reject);
    req.end(body);
  });
}

function httpGet(url: string, headers: Record<string, string>): Promise<string> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = request({
      hostname: u.hostname,
      path: u.pathname + u.search,
      method: "GET",
      headers,
    }, (res) => {
      let data = "";
      res.on("data", (c) => data += c);
      res.on("end", () => res.statusCode && res.statusCode >= 400 ? reject(new Error(`HTTP ${res.statusCode}: ${data}`)) : resolve(data));
    });
    req.on("error", reject);
    req.end();
  });
}

function httpGetBuffer(url: string, headers: Record<string, string>): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = request({
      hostname: u.hostname,
      path: u.pathname + u.search,
      method: "GET",
      headers,
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => res.statusCode && res.statusCode >= 400
        ? reject(new Error(`HTTP ${res.statusCode}: ${Buffer.concat(chunks).toString()}`))
        : resolve(Buffer.concat(chunks)));
    });
    req.on("error", reject);
    req.end();
  });
}

// List objects in a GCS bucket under a given prefix
export async function listGcsObjects(
  saKeyJson: string, bucket: string, prefix: string
): Promise<string[]> {
  const token = await getAccessToken(saKeyJson);
  const names: string[] = [];
  let pageToken = "";
  do {
    const pt = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : "";
    const resp = await httpGet(
      `${STORAGE_READ_API}/b/${bucket}/o?prefix=${encodeURIComponent(prefix)}&maxResults=200${pt}`,
      { Authorization: `Bearer ${token}` },
    );
    const data = JSON.parse(resp);
    for (const item of data.items || []) {
      names.push(item.name);
    }
    pageToken = data.nextPageToken || "";
  } while (pageToken);
  return names;
}

// Download a single object from GCS as a Buffer
export async function downloadGcsObject(
  saKeyJson: string, bucket: string, objectName: string
): Promise<Buffer> {
  const token = await getAccessToken(saKeyJson);
  return httpGetBuffer(
    `${STORAGE_READ_API}/b/${bucket}/o/${encodeURIComponent(objectName)}?alt=media`,
    { Authorization: `Bearer ${token}` },
  );
}

// Upload APK to GCS
export async function uploadToGcs(
  saKeyJson: string, bucket: string, objectName: string, data: Buffer
): Promise<string> {
  const token = await getAccessToken(saKeyJson);
  const url = `${STORAGE_API}/b/${bucket}/o?uploadType=media&name=${encodeURIComponent(objectName)}`;
  await httpPost(url, { Authorization: `Bearer ${token}` }, data, "application/vnd.android.package-archive");
  return `gs://${bucket}/${objectName}`;
}

// Create test matrix
export async function createTestMatrix(
  saKeyJson: string,
  projectId: string,
  opts: {
    appApkGcs: string;
    testApkGcs: string;
    deviceModel?: string;
    apiLevel?: string;
    timeout?: string;
    resultsBucket: string;
    resultsDir: string;
  }
): Promise<{ testMatrixId: string }> {
  const token = await getAccessToken(saKeyJson);

  const body = {
    testSpecification: {
      androidInstrumentationTest: {
        appApk: { gcsPath: opts.appApkGcs },
        testApk: { gcsPath: opts.testApkGcs },
        orchestratorOption: "USE_ORCHESTRATOR",
      },
      testTimeout: opts.timeout || "1800s",
      disableVideoRecording: false,
    },
    environmentMatrix: {
      androidDeviceList: {
        androidDevices: [{
          androidModelId: opts.deviceModel || "Pixel2",
          androidVersionId: opts.apiLevel || "30",
          locale: "en",
          orientation: "portrait",
        }],
      },
    },
    resultStorage: {
      googleCloudStorage: { gcsPath: `gs://${opts.resultsBucket}/${opts.resultsDir}/` },
    },
  };

  const resp = await httpPost(
    `${TESTING_API}/projects/${projectId}/testMatrices`,
    { Authorization: `Bearer ${token}` },
    JSON.stringify(body),
  );

  const matrix = JSON.parse(resp);
  return { testMatrixId: matrix.testMatrixId };
}

// Poll test matrix status
export async function getTestMatrix(
  saKeyJson: string,
  projectId: string,
  testMatrixId: string,
): Promise<{ state: string; outcomeSummary?: string; testExecutions: Array<{ state: string; outcome?: { summary: string }; testDetails?: { progressMessages?: string[]; errorMessage?: string } }> }> {
  const token = await getAccessToken(saKeyJson);
  const resp = await httpGet(
    `${TESTING_API}/projects/${projectId}/testMatrices/${testMatrixId}`,
    { Authorization: `Bearer ${token}` },
  );
  return JSON.parse(resp);
}

// Wait for test matrix to complete using a time-based deadline.
// Lambda max timeout is 900s — we reserve 120s for APK transfer + artifact download,
// leaving up to ~780s (13 min) for polling.
export async function waitForTestMatrix(
  saKeyJson: string,
  projectId: string,
  testMatrixId: string,
  onProgress?: (state: string) => void,
): Promise<{ state: string; passed: boolean; details: string }> {
  const POLL_INTERVAL_MS = 20_000;       // 20s between polls
  const DEADLINE_MS = 780_000;           // 13 min max polling time
  const startTime = Date.now();
  for (let i = 0; ; i++) {
    const elapsed = Date.now() - startTime;
    if (elapsed >= DEADLINE_MS) break;

    const matrix = await getTestMatrix(saKeyJson, projectId, testMatrixId);
    const state = matrix.state;

    if (onProgress) onProgress(`${state} (poll ${i + 1}, ${Math.round(elapsed / 1000)}s/${DEADLINE_MS / 1000}s)`);

    if (state === "FINISHED" || state === "ERROR" || state === "INVALID" || state === "UNSUPPORTED_ENVIRONMENT") {
      // Log full response for debugging
      console.log(`[FTL] outcomeSummary: ${matrix.outcomeSummary}`);
      console.log(`[FTL] testExecutions: ${JSON.stringify(matrix.testExecutions, null, 2)}`);
      // outcomeSummary is at matrix level: SUCCESS, FAILURE, INCONCLUSIVE, SKIPPED
      const passed = matrix.outcomeSummary === "SUCCESS";
      const details = matrix.testExecutions
        .map((e: any) => {
          const msgs = e.testDetails?.progressMessages || [];
          const lastMsg = msgs[msgs.length - 1] || "";
          return `${e.state}/${e.outcome?.summary || matrix.outcomeSummary || "unknown"}: ${e.testDetails?.errorMessage || lastMsg || "ok"}`;
        })
        .join("; ");
      return { state, passed, details };
    }

    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }

  const totalSec = Math.round((Date.now() - startTime) / 1000);
  return { state: "TIMEOUT", passed: false, details: `Polling timeout after ${totalSec}s (Lambda limit)` };
}
