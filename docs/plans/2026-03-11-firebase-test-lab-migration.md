# Firebase Test Lab Migration Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Replace EC2-based Android emulator testing with Firebase Test Lab to eliminate KVM/hardware virtualization dependency, reduce infrastructure complexity, and cut costs.

**Architecture:** The orchestrator Lambda stops launching EC2 instances. Instead, it builds Flutter APKs in a lightweight build-only EC2 (no emulator needed), uploads them to GCS, triggers Firebase Test Lab via the Cloud Testing REST API, and polls for results. The AI analysis phases (suite selection, test generation, report) remain on the build EC2. Only the emulator + test execution moves to Firebase.

**Tech Stack:** AWS Lambda (TypeScript), Firebase Test Lab (Cloud Testing API v1), Google Cloud Storage, EC2 (build-only), DynamoDB, SQS, Telegram.

---

## Cost Estimate

### Current (broken — needs $4.08/hr c5.metal for KVM)

| Component | Cost/run (15 min) | Monthly (60 runs) |
|-----------|-------------------|--------------------|
| c5.metal EC2 | $1.02 | $61.20 |
| S3 + DynamoDB | ~$0.01 | ~$0.60 |
| **Total** | **$1.03** | **~$62** |

### Proposed (Firebase Test Lab + build EC2)

| Component | Cost/run (15 min) | Monthly (60 runs) |
|-----------|-------------------|--------------------|
| c5.xlarge EC2 (build only, ~5 min) | $0.014 | $0.85 |
| Firebase Test Lab virtual device (~8 min) | $0.13 | $8.00 |
| GCS storage | ~$0.001 | ~$0.06 |
| S3 + DynamoDB | ~$0.01 | ~$0.60 |
| **Total** | **$0.16** | **~$9.50** |

### Savings: ~$52/month (85% reduction), and free tier covers ~7 runs/day

**Free tier bonus:** 60 min/day of virtual device testing = ~7 free test runs/day. For low-volume usage, Firebase Test Lab could be effectively free.

---

## Architecture Overview

```
GitLab CI / Telegram
        │
        ▼
  API Gateway (POST /agents/run)
        │
        ▼
  Lambda (orchestrator)
        │
        ├── DynamoDB: create run record (status: building)
        ├── EC2 c5.xlarge: build-only instance
        │       │
        │       ├── git clone repo
        │       ├── AI: collect context, select suites, generate tests
        │       ├── fvm flutter build apk (app APK)
        │       ├── ./gradlew assembleAndroidTest (test APK)
        │       ├── Upload APKs to GCS
        │       ├── Trigger Firebase Test Lab via REST API
        │       ├── Poll for results (or webhook)
        │       ├── Download FTL artifacts → S3
        │       ├── AI: generate report from test results
        │       ├── Send SQS result message
        │       └── Self-terminate
        │
        ▼
  Lambda (results handler)
        ├── Update DynamoDB
        ├── Telegram notification
        └── GitLab comment
```

**Key change:** EC2 no longer runs the Android emulator. It only builds APKs and orchestrates the Firebase Test Lab run. This means:
- No KVM needed → c5.xlarge ($0.17/hr) works fine
- No Xvfb, ffmpeg, emulator boot
- Firebase handles device provisioning, test execution, video recording

---

## Prerequisites (manual, one-time)

1. **Firebase project**: Create or use existing Firebase project linked to Google Cloud
2. **Enable Cloud Testing API**: `gcloud services enable testing.googleapis.com toolresults.googleapis.com`
3. **Service account**: Create a GCP service account with `roles/firebase.qaAdmin` and `roles/storage.objectAdmin`
4. **GCS bucket**: Create bucket for APK uploads and result storage (e.g. `confianca-ftl-artifacts`)
5. **Store credentials**: Add GCP service account JSON key to Lambda env as `GCP_SA_KEY_JSON` (or store in Secrets Manager)

---

## Task Breakdown

### Task 1: Set up GCP/Firebase prerequisites

**Files:**
- Create: `scripts/setup-firebase-testlab.sh`

**Step 1: Write the setup script**

```bash
#!/usr/bin/env bash
set -euo pipefail

PROJECT_ID="${GCP_PROJECT_ID:?Set GCP_PROJECT_ID}"
SA_NAME="confianca-ftl-runner"
BUCKET="confianca-ftl-artifacts"

# Enable APIs
gcloud services enable testing.googleapis.com toolresults.googleapis.com --project "$PROJECT_ID"

# Create service account
gcloud iam service-accounts create "$SA_NAME" \
  --display-name="Confianca FTL Runner" \
  --project "$PROJECT_ID"

SA_EMAIL="${SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"

# Grant roles
for role in roles/firebase.qaAdmin roles/storage.objectAdmin roles/cloudtestservice.testAdmin; do
  gcloud projects add-iam-policy-binding "$PROJECT_ID" \
    --member="serviceAccount:${SA_EMAIL}" \
    --role="$role" --quiet
done

# Create GCS bucket
gsutil mb -p "$PROJECT_ID" -l us-central1 "gs://${BUCKET}" 2>/dev/null || true

# Generate key
gcloud iam service-accounts keys create /tmp/ftl-sa-key.json \
  --iam-account="$SA_EMAIL"

echo "Service account key saved to /tmp/ftl-sa-key.json"
echo "Add this as Lambda env var GCP_SA_KEY_JSON (base64 encoded):"
echo ""
base64 -w0 /tmp/ftl-sa-key.json
```

**Step 2: Run the script and store the key**

```bash
chmod +x scripts/setup-firebase-testlab.sh
GCP_PROJECT_ID=your-project-id ./scripts/setup-firebase-testlab.sh
```

Store the base64-encoded key in Lambda env:
```bash
aws lambda update-function-configuration \
  --function-name confianca-orchestrator \
  --environment "Variables={...,GCP_SA_KEY_JSON=$(base64 -w0 /tmp/ftl-sa-key.json),GCS_BUCKET=confianca-ftl-artifacts,GCP_PROJECT_ID=your-project-id}" \
  --region us-east-1
```

**Step 3: Commit**

```bash
git add scripts/setup-firebase-testlab.sh
git commit -m "feat: add Firebase Test Lab setup script"
```

---

### Task 2: Add Firebase Test Lab client to orchestrator

**Files:**
- Create: `orchestrator/ftl-client.ts`
- Modify: `orchestrator/package.json`

**Step 1: Write the FTL client module**

This module handles GCP auth, GCS uploads, test matrix creation, and result polling.

```typescript
// orchestrator/ftl-client.ts
import { request } from "https";
import { URL } from "url";

const TESTING_API = "https://testing.googleapis.com/v1";
const STORAGE_API = "https://storage.googleapis.com/upload/storage/v1";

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
  });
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
): Promise<{ state: string; testExecutions: Array<{ state: string; testDetails?: { errorMessage?: string } }> }> {
  const token = await getAccessToken(saKeyJson);
  const resp = await httpGet(
    `${TESTING_API}/projects/${projectId}/testMatrices/${testMatrixId}`,
    { Authorization: `Bearer ${token}` },
  );
  return JSON.parse(resp);
}

// Wait for test matrix to complete (poll every 30s, max 30 min)
export async function waitForTestMatrix(
  saKeyJson: string,
  projectId: string,
  testMatrixId: string,
  onProgress?: (state: string) => void,
): Promise<{ state: string; passed: boolean; details: string }> {
  const MAX_POLLS = 60; // 30s * 60 = 30 min
  for (let i = 0; i < MAX_POLLS; i++) {
    const matrix = await getTestMatrix(saKeyJson, projectId, testMatrixId);
    const state = matrix.state;

    if (onProgress) onProgress(state);

    if (state === "FINISHED" || state === "ERROR" || state === "INVALID" || state === "UNSUPPORTED_ENVIRONMENT") {
      const passed = state === "FINISHED" &&
        matrix.testExecutions.every((e) => e.state === "COMPLETE" || e.state === "FINISHED");
      const details = matrix.testExecutions
        .map((e) => `${e.state}: ${e.testDetails?.errorMessage || "ok"}`)
        .join("; ");
      return { state, passed, details };
    }

    await new Promise((r) => setTimeout(r, 30_000));
  }

  return { state: "TIMEOUT", passed: false, details: "Polling timeout after 30 min" };
}
```

**Step 2: Add no new dependencies needed**

The client uses only Node.js built-ins (`https`, `crypto`, `url`). No package.json changes required since `@aws-sdk/*` is already external.

**Step 3: Verify it compiles**

```bash
cd orchestrator && npx esbuild ftl-client.ts --bundle --platform=node --target=node20 --outfile=/dev/null --external:@aws-sdk/*
```

**Step 4: Commit**

```bash
git add orchestrator/ftl-client.ts
git commit -m "feat: add Firebase Test Lab client (zero deps, GCP JWT auth)"
```

---

### Task 3: Create build-only agent-runner

**Files:**
- Create: `agent-runner/agent-runner-ftl.sh`

This replaces the current `agent-runner.sh`. It does everything EXCEPT running the emulator and executing tests — those are delegated to Firebase Test Lab.

**Step 1: Write agent-runner-ftl.sh**

The script flow:
1. Clone repo, read config
2. AI phases (context, select suites, generate tests)
3. Build app APK + test APK (no emulator needed)
4. Upload APKs to GCS via pre-signed URL or `gcloud`
5. Signal Lambda to trigger Firebase Test Lab (via SQS message with APK paths)
6. Wait for FTL results (poll via Lambda, or wait for callback)
7. Download FTL artifacts, run AI report
8. Send final SQS result, self-terminate

Key differences from current agent-runner.sh:
- No `start_emulator`, `stop_emulator`, `start_recording`, `stop_recording`
- No Xvfb, ffmpeg
- Adds APK build step (`./gradlew assembleDebug assembleAndroidTest`)
- Adds GCS upload step
- Adds FTL trigger + poll step
- Downloads FTL results (video, logs, test XML) to artifacts dir

```bash
#!/usr/bin/env bash
set -Eeuo pipefail

# [Same header variables as current agent-runner.sh]
# [Same early logging setup]
# [Same source android-flutter.sh + install Node + install FVM]

# --- CLONE & CONFIG ---
clone_repo
read_config

# --- AI PHASES ---
collect_context
ai_select_suites
ai_generate_tests

# --- BUILD APKs ---
echo "[STEP] Building APKs for Firebase Test Lab..."
notify_telegram "🔨 *Building APKs*
*Branch:* ${REPO_BRANCH} | *Run ID:* \`${RUN_ID}\`"

(cd "$REPO_DIR" && fvm flutter pub get)

# Build app APK with integration test target
INTEGRATION_TEST_FILE="integration_test/app_test.dart"
if [ -n "$SELECTED_SUITES" ]; then
  # Use the first selected suite's test file as target
  SUITE=$(echo "$SELECTED_SUITES" | cut -d, -f1)
  SUITE_CMD=$(yq -r ".suites.\"${SUITE}\" // \"\"" "$CONFIG_FILE")
  # Extract the test file path from the command
  TEST_FILE=$(echo "$SUITE_CMD" | grep -oP 'integration_test/\S+\.dart' || echo "")
  if [ -n "$TEST_FILE" ]; then
    INTEGRATION_TEST_FILE="$TEST_FILE"
  fi
fi

(cd "$REPO_DIR/android" && ./gradlew app:assembleDebug -Ptarget="$INTEGRATION_TEST_FILE" --no-daemon) \
  2>&1 | tee "${LOGS_DIR}/build-app.log"

(cd "$REPO_DIR/android" && ./gradlew app:assembleAndroidTest --no-daemon) \
  2>&1 | tee "${LOGS_DIR}/build-test.log"

APP_APK="${REPO_DIR}/build/app/outputs/apk/debug/app-debug.apk"
TEST_APK="${REPO_DIR}/build/app/outputs/apk/androidTest/debug/app-debug-androidTest.apk"

if [ ! -f "$APP_APK" ] || [ ! -f "$TEST_APK" ]; then
  echo "ERROR: APK build failed"
  exit 1
fi

# --- UPLOAD APKs TO S3 (Lambda will upload to GCS) ---
echo "[STEP] Uploading APKs..."
aws s3 cp "$APP_APK" "s3://${S3_BUCKET}/${RUN_ID}/apk/app-debug.apk" --region "$AWS_REGION"
aws s3 cp "$TEST_APK" "s3://${S3_BUCKET}/${RUN_ID}/apk/app-debug-androidTest.apk" --region "$AWS_REGION"

# --- SIGNAL LAMBDA TO TRIGGER FTL ---
echo "[STEP] Signaling Lambda to trigger Firebase Test Lab..."
FTL_REQUEST=$(jq -n \
  --arg runId "$RUN_ID" \
  --arg appApk "s3://${S3_BUCKET}/${RUN_ID}/apk/app-debug.apk" \
  --arg testApk "s3://${S3_BUCKET}/${RUN_ID}/apk/app-debug-androidTest.apk" \
  --arg selectedSuites "${SELECTED_SUITES:-all}" \
  '{type: "ftl-trigger", runId: $runId, appApk: $appApk, testApk: $testApk, selectedSuites: $selectedSuites}')

aws sqs send-message --queue-url "$RESULT_QUEUE_URL" --message-body "$FTL_REQUEST" --region "$AWS_REGION"

# --- POLL FOR FTL RESULTS ---
# Lambda handles FTL execution. We poll S3 for the results file.
echo "[STEP] Waiting for Firebase Test Lab results..."
FTL_RESULTS_KEY="${RUN_ID}/ftl-results.json"
FTL_TIMEOUT=1800  # 30 min
FTL_ELAPSED=0

while [ "$FTL_ELAPSED" -lt "$FTL_TIMEOUT" ]; do
  if aws s3 cp "s3://${S3_BUCKET}/${FTL_RESULTS_KEY}" "${ARTIFACTS_DIR}/ftl-results.json" --region "$AWS_REGION" 2>/dev/null; then
    echo "[STEP] FTL results received"
    break
  fi
  sleep 30
  FTL_ELAPSED=$((FTL_ELAPSED + 30))
  echo "  Waiting for FTL results... (${FTL_ELAPSED}s)"
  s3_upload_log
done

if [ ! -f "${ARTIFACTS_DIR}/ftl-results.json" ]; then
  echo "ERROR: FTL results timeout"
  exit 1
fi

# --- DOWNLOAD FTL ARTIFACTS ---
FTL_STATUS=$(jq -r '.state' "${ARTIFACTS_DIR}/ftl-results.json")
FTL_GCS_DIR=$(jq -r '.gcsResultsDir // ""' "${ARTIFACTS_DIR}/ftl-results.json")

if [ -n "$FTL_GCS_DIR" ] && command -v gsutil >/dev/null 2>&1; then
  gsutil -m cp -r "${FTL_GCS_DIR}*" "${ARTIFACTS_DIR}/ftl/" 2>/dev/null || true
fi

# --- AI REPORT ---
ai_generate_report

# Exit with appropriate code
if [ "$FTL_STATUS" = "FINISHED" ] && jq -e '.passed' "${ARTIFACTS_DIR}/ftl-results.json" >/dev/null 2>&1; then
  exit 0
else
  exit 1
fi
```

**Step 2: Upload to S3**

```bash
aws s3 cp agent-runner/agent-runner-ftl.sh s3://confianca-test-artifacts/bootstrap/agent-runner-ftl.sh --region us-east-1
```

**Step 3: Commit**

```bash
git add agent-runner/agent-runner-ftl.sh
git commit -m "feat: add FTL-based agent-runner (build + delegate to Firebase)"
```

---

### Task 4: Add FTL trigger handler to Lambda

**Files:**
- Modify: `orchestrator/handler.ts`

**Step 1: Add FTL trigger logic to resultsHandler**

The `resultsHandler` already processes SQS messages. Add a new message type `ftl-trigger` that:
1. Downloads APKs from S3
2. Uploads them to GCS
3. Creates a Firebase Test Lab test matrix
4. Polls for results
5. Writes `ftl-results.json` to S3 for the EC2 builder to pick up
6. Updates DynamoDB status

```typescript
// In resultsHandler, add:
import { uploadToGcs, createTestMatrix, waitForTestMatrix } from "./ftl-client";

// Inside the SQS message processing:
const body = JSON.parse(record.body);

if (body.type === "ftl-trigger") {
  await handleFtlTrigger(body);
  continue;
}

async function handleFtlTrigger(msg: {
  runId: string;
  appApk: string;
  testApk: string;
  selectedSuites: string;
}) {
  const saKeyJson = Buffer.from(process.env.GCP_SA_KEY_JSON!, "base64").toString();
  const projectId = process.env.GCP_PROJECT_ID!;
  const gcsBucket = process.env.GCS_BUCKET!;

  // Update status
  await dynamo.send(new UpdateItemCommand({
    TableName: TABLE_NAME,
    Key: { runId: { S: msg.runId } },
    UpdateExpression: "SET #s = :s",
    ExpressionAttributeNames: { "#s": "status" },
    ExpressionAttributeValues: { ":s": { S: "testing" } },
  }));

  // Download APKs from S3
  const s3 = new S3Client({ region: process.env.AWS_REGION });
  const appApkResp = await s3.send(new GetObjectCommand({
    Bucket: S3_BUCKET,
    Key: `${msg.runId}/apk/app-debug.apk`,
  }));
  const testApkResp = await s3.send(new GetObjectCommand({
    Bucket: S3_BUCKET,
    Key: `${msg.runId}/apk/app-debug-androidTest.apk`,
  }));

  const appApkData = Buffer.from(await appApkResp.Body!.transformToByteArray());
  const testApkData = Buffer.from(await testApkResp.Body!.transformToByteArray());

  // Upload to GCS
  const appGcs = await uploadToGcs(saKeyJson, gcsBucket, `${msg.runId}/app-debug.apk`, appApkData);
  const testGcs = await uploadToGcs(saKeyJson, gcsBucket, `${msg.runId}/app-debug-androidTest.apk`, testApkData);

  await sendTelegramNotification(
    `🧪 *Firebase Test Lab started*\n*Suites:* ${msg.selectedSuites}\n*Run ID:* \`${msg.runId}\``
  );

  // Create test matrix
  const { testMatrixId } = await createTestMatrix(saKeyJson, projectId, {
    appApkGcs: appGcs,
    testApkGcs: testGcs,
    deviceModel: "Pixel2",
    apiLevel: "30",
    timeout: "1800s",
    resultsBucket: gcsBucket,
    resultsDir: `results/${msg.runId}`,
  });

  // Poll for results
  const result = await waitForTestMatrix(saKeyJson, projectId, testMatrixId, (state) => {
    console.log(`FTL matrix ${testMatrixId}: ${state}`);
  });

  // Write results to S3 for EC2 builder to pick up
  await s3.send(new PutObjectCommand({
    Bucket: S3_BUCKET,
    Key: `${msg.runId}/ftl-results.json`,
    Body: JSON.stringify({
      state: result.state,
      passed: result.passed,
      details: result.details,
      testMatrixId,
      gcsResultsDir: `gs://${gcsBucket}/results/${msg.runId}/`,
    }),
  }));

  await sendTelegramNotification(
    `${result.passed ? "✅" : "❌"} *FTL tests ${result.passed ? "passed" : "failed"}*\n*Details:* ${result.details}\n*Run ID:* \`${msg.runId}\``
  );
}
```

**Step 2: Add new env vars to Lambda**

```bash
aws lambda update-function-configuration \
  --function-name confianca-orchestrator-results \
  --timeout 900 \
  --environment "Variables={...,GCP_SA_KEY_JSON=...,GCS_BUCKET=confianca-ftl-artifacts,GCP_PROJECT_ID=...}" \
  --region us-east-1
```

Note: Results Lambda timeout must be increased to 15 min (900s) to allow FTL polling.

**Step 3: Verify build**

```bash
cd orchestrator && npm run build
```

**Step 4: Commit**

```bash
git add orchestrator/handler.ts
git commit -m "feat: add FTL trigger handler in results Lambda"
```

---

### Task 5: Prepare the Flutter repo for instrumentation tests

**Files:**
- Modify (in confianca-app repo): `android/app/src/androidTest/java/.../MainActivityTest.java`
- Modify (in confianca-app repo): `android/app/build.gradle`

**Step 1: Create the instrumentation test runner**

The confianca-app repo needs a one-time setup to make Flutter integration tests work as Android instrumentation tests for Firebase Test Lab.

Create `android/app/src/androidTest/java/com/example/confianca/MainActivityTest.java`:

```java
package com.example.confianca; // adjust to match actual package

import androidx.test.rule.ActivityTestRule;
import dev.flutter.plugins.integration_test.FlutterTestRunner;
import org.junit.Rule;
import org.junit.runner.RunWith;

@RunWith(FlutterTestRunner.class)
public class MainActivityTest {
    @Rule
    public ActivityTestRule<MainActivity> rule =
        new ActivityTestRule<>(MainActivity.class, true, false);
}
```

**Step 2: Add test dependencies to build.gradle**

In `android/app/build.gradle`:

```gradle
android {
    defaultConfig {
        testInstrumentationRunner "androidx.test.runner.AndroidJUnitRunner"
    }
}

dependencies {
    testImplementation 'junit:junit:4.12'
    androidTestImplementation 'androidx.test:runner:1.2.0'
    androidTestImplementation 'androidx.test.espresso:espresso-core:3.2.0'
}
```

**Step 3: Commit (in confianca-app repo)**

```bash
git add android/app/src/androidTest/ android/app/build.gradle
git commit -m "feat: add instrumentation test runner for Firebase Test Lab"
```

---

### Task 6: Update orchestrator to use build-only flow

**Files:**
- Modify: `orchestrator/handler.ts` (buildUserData function)

**Step 1: Update buildUserData to use agent-runner-ftl.sh**

Change the bootstrap script download from `agent-runner.sh` to `agent-runner-ftl.sh`:

```typescript
// In buildUserData(), change:
`  aws s3 cp s3://${S3_BUCKET}/bootstrap/agent-runner.sh /usr/local/bin/agent-runner.sh`,
// To:
`  aws s3 cp s3://${S3_BUCKET}/bootstrap/agent-runner-ftl.sh /usr/local/bin/agent-runner.sh`,
```

Also remove `xvfb ffmpeg` from apt-get install (no longer needed).

**Step 2: Add new status to DynamoDB flow**

Update status transitions: `launching` → `building` → `testing` → `completed/failed/timeout`

**Step 3: Build and deploy**

```bash
cd orchestrator && npm run build && zip -j dist/handler.zip dist/handler.js
for fn in confianca-orchestrator confianca-orchestrator-results confianca-orchestrator-timeout; do
  aws lambda update-function-code --function-name $fn --zip-file fileb://dist/handler.zip --region us-east-1
done
```

**Step 4: Commit**

```bash
git add orchestrator/handler.ts
git commit -m "feat: switch orchestrator to FTL-based agent-runner"
```

---

### Task 7: End-to-end testing

**Step 1: Trigger a test run**

```bash
curl -X POST https://zsdw5rbfc5.execute-api.us-east-1.amazonaws.com/agents/run \
  -H "Authorization: Bearer $AGENT_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"branch": "develop", "test_suite": "login"}'
```

**Step 2: Monitor progress**

- Check DynamoDB status transitions: `launching` → `building` → `testing` → `completed`
- Check S3 for APK uploads at `${RUN_ID}/apk/`
- Check Telegram for FTL status notifications
- Check S3 for `ftl-results.json`
- Verify FTL artifacts are downloadable from GCS

**Step 3: Verify Telegram notifications**

Expected notification flow:
1. "Cloud Agent Launched" (from Lambda)
2. "Cloning repo" → "Building APKs" (from EC2)
3. "Firebase Test Lab started" (from Lambda)
4. "FTL tests passed/failed" (from Lambda)
5. "Tests finished" + report (from EC2)

---

### Task 8: Cleanup — remove emulator infrastructure

**Files:**
- Delete: EC2 emulator-related code from agent-runner
- Modify: Launch template to remove 60GB volume requirement (APK build needs ~20GB)
- Delete: Old AMI images (optional, to stop paying for EBS snapshots)

**Step 1: Update launch template with smaller volume**

```bash
aws ec2 create-launch-template-version \
  --launch-template-id lt-0726ac4d14ebf6062 \
  --source-version '$Default' \
  --launch-template-data '{
    "BlockDeviceMappings": [{"DeviceName": "/dev/sda1", "Ebs": {"VolumeSize": 30, "VolumeType": "gp3"}}]
  }' \
  --region us-east-1
```

**Step 2: Deregister old AMIs (optional)**

```bash
for ami in ami-0a0b6208a8f14bb0c ami-01227debbe41fcc08 ami-0b2f37374e6fc24ac; do
  aws ec2 deregister-image --image-id $ami --region us-east-1
done
```

**Step 3: Commit**

```bash
git commit -m "chore: remove emulator infrastructure, reduce volume to 30GB"
```

---

## Risk Mitigation

| Risk | Mitigation |
|------|------------|
| FTL API rate limits | Start with single device, scale later |
| APK build failure on headless EC2 | Test Gradle build locally first (Task 5) |
| GCS upload timeout in Lambda | 15 min Lambda timeout; APKs are ~30-50MB |
| FTL queue delays | 30 min polling timeout; fall back to error |
| Flutter instrumentation test compatibility | Validate with `gcloud firebase test android run` locally first |
| Cost overrun | Free tier covers ~7 runs/day; set billing alerts |

## Rollback Plan

Keep the old `agent-runner.sh` on S3. To rollback, change `buildUserData()` back to download `agent-runner.sh` instead of `agent-runner-ftl.sh` and redeploy Lambda. The EC2 flow still works with `.metal` instances if needed.
