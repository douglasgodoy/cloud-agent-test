# Napkin Runbook

## Curation Rules
- Re-prioritize on every read.
- Keep recurring, high-value notes only.
- Max 10 items per category.
- Each item includes date + "Do instead".

## Architecture Overview
1. **[2026-03-12] Pipeline flow: GitLab CI -> API GW -> Lambda -> EC2 (build) -> S3 (APKs) -> SQS -> Lambda (FTL) -> S3 (results) -> EC2 (poll)**
   Do instead: Always trace issues through this full chain; failures can occur at any handoff point.

2. **[2026-03-12] Three Lambdas share one handler.js bundle: orchestrator (API GW), results (SQS), timeout (EventBridge)**
   Do instead: Deploy to ALL three functions after any handler.ts change: `for fn in confianca-orchestrator confianca-orchestrator-results confianca-orchestrator-timeout; do aws lambda update-function-code ...`

## Execution & Validation (Highest Priority)
1. **[2026-03-12] EC2 agent-runner-ftl.sh lives on S3, not in the app repo**
   Do instead: After editing agent-runner-ftl.sh, always `aws s3 cp` it to `s3://confianca-test-artifacts/bootstrap/agent-runner-ftl.sh` AND deploy Lambda handler.zip to all 3 functions.

2. **[2026-03-12] SQS re-triggers reuse OLD APKs — script changes only take effect on full EC2 builds**
   Do instead: When testing agent-runner changes (like MainActivityTest injection), trigger a new full run via API, not SQS re-trigger.

3. **[2026-03-12] API Gateway requires Bearer token for POST /agents/run**
   Do instead: `curl -H "Authorization: Bearer $TOKEN" -X POST https://zsdw5rbfc5.execute-api.us-east-1.amazonaws.com/agents/run -d '{"branch":"develop","testSuite":"all"}'`. Token is in Lambda env `AGENT_API_TOKEN`.

## Shell & Command Reliability
1. **[2026-03-12] cloud-init runs scripts under dash, not bash**
   Do instead: Use `#!/bin/sh` wrapper that re-execs under bash: `if [ -z "$BASH_VERSION" ]; then exec /bin/bash "$0" "$@"; fi`

2. **[2026-03-12] CloudWatch logs have 1-3 min delay**
   Do instead: When polling Lambda logs, allow adequate time before concluding no output exists. Use `--start-time $(date -d 'N min ago' +%s000)`.

## Domain Behavior Guardrails
1. **[2026-03-12] Flutter FTL instrumentation tests need MainActivityTest.java with @RunWith(FlutterTestRunner.class)**
   Do instead: agent-runner-ftl.sh auto-injects this file if missing. Without it, AndroidJUnitRunner finds 0 test cases.

2. **[2026-03-12] FTL orchestratorOption must be DO_NOT_USE_ORCHESTRATOR for Flutter**
   Do instead: USE_ORCHESTRATOR enumerates JUnit @Test methods (Flutter has none). Always use DO_NOT_USE_ORCHESTRATOR.

3. **[2026-03-12] App APK must be built with `flutter build apk --target=<integration_test>`, not gradlew -Ptarget**
   Do instead: Only `flutter build apk --target=...` reliably embeds Dart test code as entry point. Always use `app_test.dart` consolidated entry point.

4. **[2026-03-12] GCP service account key is base64-encoded in Lambda env**
   Do instead: Decode with `Buffer.from(raw, "base64").toString("utf-8")` before JSON.parse.

5. **[2026-03-12] Node.js http.request() requires req.end() to send**
   Do instead: Always call `req.end()` after setting up request handlers. Missing it causes socket hang up after timeout.

6. **[2026-03-12] `local` keyword in bash can only be used inside functions, not top-level**
   Do instead: Use bare variable assignments at top-level script scope. `local foo=bar` outside a function kills the script under `set -e`.

7. **[2026-03-12] Monorepo support: FLUTTER_DIR vs REPO_DIR**
   Do instead: All Flutter ops (build.gradle patches, flutter build, pub get) use `$FLUTTER_DIR`. Git ops (clone, diff, AI context) use `$REPO_DIR`. `PROJECT_SUBDIR` env var connects them.

8. **[2026-03-12] .cloud-agent.yml setup commands may have stale `cd <repo>` prefix**
   Do instead: `read_config` strips leading `cd <dir> &&` since `run_setup` already runs from `$FLUTTER_DIR`.

9. **[2026-03-12] Test credentials via --dart-define are compile-time constants**
   Do instead: Pass E2E_TEST_CPF, E2E_TEST_PASSWORD etc. via Lambda env → EC2 user-data → `--dart-define` during `flutter build apk`. Without them, `testCredentials.isConfigured` is false and tests skip.

## Infrastructure Gotchas
1. **[2026-03-12] t3.large CPU throttles on sustained builds (burstable) — 55min build time**
   Do instead: Use c5.2xlarge for builds (~18min). Launch template v6 should use c5.2xlarge.

2. **[2026-03-12] Lambda OOM at 256MB buffering 182MB APK**
   Do instead: Results Lambda needs 1024MB minimum for APK download/upload to GCS.

3. **[2026-03-12] SQS visibility timeout must match Lambda timeout**
   Do instead: Both should be 900s. Mismatch causes duplicate processing.

4. **[2026-03-12] FTL device model "Pixel2" doesn't exist — must use "Pixel2.arm"**
   Do instead: Always use `Pixel2.arm` for ARM virtual devices in FTL.
