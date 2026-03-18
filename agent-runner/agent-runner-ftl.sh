#!/usr/bin/env bash
set -Eeuo pipefail

# ---------------------------------------------------------------------------
# Firebase Test Lab build-only agent runner
# Builds APKs, delegates test execution to Firebase Test Lab via SQS trigger,
# polls for results, and runs AI report phases.
# ---------------------------------------------------------------------------

RUN_ID=${RUN_ID:-$(date +%s)}
REPO_URL=${REPO_URL:?REPO_URL is required}
REPO_BRANCH=${REPO_BRANCH:-homolog}
TEST_SUITE=${TEST_SUITE:-all}
S3_BUCKET=${S3_BUCKET:?S3_BUCKET is required}
RESULT_QUEUE_URL=${RESULT_QUEUE_URL:-}
AWS_REGION=${AWS_REGION:-us-east-1}
WORK_ROOT=${WORK_ROOT:-/opt/cloud-agent}

# AI configuration
AI_PROVIDER=${AI_PROVIDER:-claude}
AI_MODEL=${AI_MODEL:-claude-sonnet-4-6}
AI_API_KEY=${AI_API_KEY:-}
MAIN_BRANCH=${MAIN_BRANCH:-main}
PROJECT_SUBDIR=${PROJECT_SUBDIR:-}
LAST_AI_COMMIT=${LAST_AI_COMMIT:-}

AI_ANALYZER=${AI_ANALYZER:-/usr/local/bin/ai-analyzer.js}
SELECTED_SUITES=""

# Directory layout (ARTIFACTS_DIR must be defined before AI paths)
RUN_DIR="${WORK_ROOT}/${RUN_ID}"
REPO_DIR="${RUN_DIR}/repo"
# FLUTTER_DIR is the root of the Flutter project (may be a subdirectory in monorepos)
if [ -n "$PROJECT_SUBDIR" ]; then
  FLUTTER_DIR="${REPO_DIR}/${PROJECT_SUBDIR}"
else
  FLUTTER_DIR="${REPO_DIR}"
fi
ARTIFACTS_DIR="${RUN_DIR}/artifacts"
LOGS_DIR="${ARTIFACTS_DIR}/logs"
METADATA_FILE="${ARTIFACTS_DIR}/metadata.json"
RESULTS_FILE="${ARTIFACTS_DIR}/results.json"
LOG_FILE="${LOGS_DIR}/agent-runner.log"

# AI artifact paths (depend on ARTIFACTS_DIR)
AI_DIR="${ARTIFACTS_DIR}/ai"
CONTEXT_FILE="${AI_DIR}/context.json"
SELECTED_SUITES_FILE="${AI_DIR}/selected-suites.json"
GENERATED_TEST_FILE="${AI_DIR}/generated-tests/ai_generated_test.dart"
REPORT_FILE="${AI_DIR}/report.md"

# FTL artifact paths
FTL_DIR="${ARTIFACTS_DIR}/ftl"
FTL_RESULTS_FILE="${ARTIFACTS_DIR}/ftl-results.json"

START_EPOCH=$(date +%s)
STARTED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)

TELEGRAM_BOT_TOKEN=${TELEGRAM_BOT_TOKEN:-}
TELEGRAM_CHAT_ID=${TELEGRAM_CHAT_ID:-}

# cloud-init doesn't set HOME
export HOME="${HOME:-/root}"

# ---------------------------------------------------------------------------
# Set up logging FIRST so all install steps are visible
# ---------------------------------------------------------------------------

mkdir -p "$LOGS_DIR" "$AI_DIR" "${AI_DIR}/generated-tests" "$FTL_DIR"
exec > >(tee -a "$LOG_FILE") 2>&1

s3_upload_log() {
  aws s3 cp "$LOG_FILE" "s3://${S3_BUCKET}/${RUN_ID}/logs/agent-runner.log" \
    --region "$AWS_REGION" 2>/dev/null || true
}

trap 's3_upload_log' EXIT

echo "=== agent-runner-ftl.sh started $(date -u) ==="
echo "RUN_ID=${RUN_ID} BRANCH=${REPO_BRANCH} SUITE=${TEST_SUITE}"
echo "WORK_ROOT=${WORK_ROOT} ARTIFACTS_DIR=${ARTIFACTS_DIR}"
echo "PROJECT_SUBDIR=${PROJECT_SUBDIR:-<root>} FLUTTER_DIR=${FLUTTER_DIR}"
s3_upload_log

# ---------------------------------------------------------------------------
# Source Android/Flutter environment from AMI (sets ANDROID_SDK_ROOT, fvm PATH)
# ---------------------------------------------------------------------------

if [ -f /etc/profile.d/android-flutter.sh ]; then
  set +u  # profile script may reference unset vars
  source /etc/profile.d/android-flutter.sh
  set -u
fi

# Fallback: if profile.d didn't set paths, apply known AMI defaults
export ANDROID_SDK_ROOT="${ANDROID_SDK_ROOT:-/opt/android-sdk}"
export JAVA_HOME="${JAVA_HOME:-/usr/lib/jvm/java-17-openjdk-amd64}"
export PATH="/root/.pub-cache/bin:${HOME}/.pub-cache/bin:${ANDROID_SDK_ROOT}/cmdline-tools/latest/bin:${ANDROID_SDK_ROOT}/platform-tools:${PATH}"

# ---------------------------------------------------------------------------
# Ensure Node.js 18+ is available (ai-analyzer.js needs ES modules + fetch)
# ---------------------------------------------------------------------------

install_modern_node() {
  if command -v node >/dev/null 2>&1; then
    local ver
    ver=$(node --version 2>/dev/null | sed 's/v//' | cut -d. -f1)
    if [ "${ver:-0}" -ge 18 ]; then
      echo "[NODE] Node.js $(node --version) already available"
      return 0
    fi
  fi
  echo "[NODE] Installing Node.js 20 LTS..."
  curl -fsSL https://deb.nodesource.com/setup_20.x | bash - 2>&1 | tail -3
  apt-get install -y nodejs 2>&1 | tail -3
  echo "[NODE] Installed: $(node --version 2>&1)"
}

echo "[SETUP] Installing Node.js..."
install_modern_node
s3_upload_log

# ---------------------------------------------------------------------------
# Ensure FVM + Flutter are available (AMI build may have failed to install)
# ---------------------------------------------------------------------------

install_fvm_flutter() {
  if command -v fvm >/dev/null 2>&1; then
    echo "[FVM] fvm already available: $(fvm --version 2>&1)"
    return 0
  fi
  echo "[FVM] fvm not found — installing..."
  curl -fsSL https://fvm.app/install.sh | bash 2>&1 || true
  # FVM installer puts binary in various locations; find it
  for p in /root/fvm/bin "$HOME/fvm/bin" /root/.pub-cache/bin "$HOME/.pub-cache/bin" /usr/local/bin "$HOME/.fvm" "$HOME/fvm-flutter/bin"; do
    if [ -x "${p}/fvm" ]; then
      export PATH="${p}:${PATH}"
      echo "[FVM] Found fvm at ${p}/fvm"
      break
    fi
  done
  if ! command -v fvm >/dev/null 2>&1; then
    # Try dart pub global activate as fallback
    if command -v dart >/dev/null 2>&1; then
      echo "[FVM] Trying dart pub global activate fvm..."
      dart pub global activate fvm 2>&1
      export PATH="$HOME/.pub-cache/bin:$PATH"
    fi
  fi
  if ! command -v fvm >/dev/null 2>&1; then
    echo "[FVM] ERROR: Could not install fvm"
    return 1
  fi
  echo "[FVM] fvm version: $(fvm --version 2>&1)"
  # Install Flutter if not cached
  local flutter_ver="${FLUTTER_VERSION:-3.29.2}"
  if ! fvm list 2>/dev/null | grep -q "${flutter_ver}"; then
    echo "[FVM] Installing Flutter ${flutter_ver} (this may take several minutes)..."
    fvm install "${flutter_ver}" --skip-pub-get 2>&1
  fi
  fvm global "${flutter_ver}" 2>&1
  echo "[FVM] Flutter setup complete"
}

echo "[SETUP] Installing FVM + Flutter..."
install_fvm_flutter
s3_upload_log

echo "ANDROID_SDK_ROOT=${ANDROID_SDK_ROOT:-not set}"
echo "PATH=${PATH}"
echo "node: $(node --version 2>&1 || echo 'not found')"
echo "aws: $(aws --version 2>&1 || echo 'not found')"
echo "git: $(git --version 2>&1 || echo 'not found')"
echo "fvm: $(fvm --version 2>&1 || echo 'not found')"
echo "yq: $(yq --version 2>&1 || echo 'not found')"
s3_upload_log

# ---------------------------------------------------------------------------
# Telegram status updates (best-effort, never fails the build)
# ---------------------------------------------------------------------------

notify_telegram() {
  local text="$1"
  if [ -z "$TELEGRAM_BOT_TOKEN" ] || [ -z "$TELEGRAM_CHAT_ID" ]; then
    return
  fi
  curl -fsSL -X POST "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage" \
    -H "Content-Type: application/json" \
    -d "$(jq -n --arg chat_id "$TELEGRAM_CHAT_ID" --arg text "$text" \
      '{chat_id: $chat_id, text: $text, parse_mode: "Markdown", disable_web_page_preview: true}')" \
    >/dev/null 2>&1 || true
}

# ---------------------------------------------------------------------------
# IMDS helpers
# ---------------------------------------------------------------------------

get_imds_token() {
  curl -fsSL -X PUT 'http://169.254.169.254/latest/api/token' \
    -H 'X-aws-ec2-metadata-token-ttl-seconds: 300' || true
}

instance_metadata() {
  local path="$1"
  local token

  token=$(get_imds_token)
  if [ -n "$token" ]; then
    curl -fsSL -H "X-aws-ec2-metadata-token: $token" \
      "http://169.254.169.254/latest/meta-data/${path}" || true
    return
  fi

  curl -fsSL "http://169.254.169.254/latest/meta-data/${path}" || true
}

# ---------------------------------------------------------------------------
# Repo
# ---------------------------------------------------------------------------

clone_repo() {
  rm -rf "$REPO_DIR"
  # --no-single-branch fetches all branch tips so git can find the merge-base
  # between REPO_BRANCH and MAIN_BRANCH. Without it, shallow clones create
  # disconnected histories and `git diff origin/main...HEAD` returns nothing.
  git clone --branch "$REPO_BRANCH" --depth 100 --no-single-branch "$REPO_URL" "$REPO_DIR"

  # .cloud-agent.yml commands may reference the repo by name (e.g. "cd confianca-app").
  # Extract repo name from URL and create a symlink so those commands work.
  local repo_name
  repo_name=$(basename "$REPO_URL" .git)
  if [ -n "$repo_name" ] && [ "$repo_name" != "repo" ]; then
    ln -sfn "$REPO_DIR" "${RUN_DIR}/${repo_name}"
  fi
}

# ---------------------------------------------------------------------------
# Config — reads .cloud-agent.yml via yq
# ---------------------------------------------------------------------------

CONFIG_FILE=""
SETUP_CMD=""
TEST_CMD=""

read_config() {
  # In monorepos, .cloud-agent.yml lives in the Flutter project subdir
  CONFIG_FILE="${FLUTTER_DIR}/.cloud-agent.yml"

  if [ ! -f "$CONFIG_FILE" ]; then
    echo "ERROR: .cloud-agent.yml not found in repo root"
    exit 1
  fi

  SETUP_CMD=$(yq -r '.setup // ""' "$CONFIG_FILE")

  # Strip legacy "cd <dir> && " prefix — run_setup already runs from $FLUTTER_DIR
  SETUP_CMD=$(echo "$SETUP_CMD" | sed 's/^cd [^ ]* *&& *//')

  # Try suite-specific command first, fall back to generic .test
  TEST_CMD=$(yq -r ".suites.\"${TEST_SUITE}\" // .test // \"\"" "$CONFIG_FILE")

  if [ -z "$TEST_CMD" ]; then
    echo "ERROR: No test command found in .cloud-agent.yml (checked .suites.${TEST_SUITE} and .test)"
    exit 1
  fi
}

# ---------------------------------------------------------------------------
# AI phases
# ---------------------------------------------------------------------------

collect_context() {
  if [ ! -f "$AI_ANALYZER" ]; then
    echo "[AI] ai-analyzer.js not found at ${AI_ANALYZER} -- skipping AI phases"
    return
  fi
  AI_PROVIDER="$AI_PROVIDER" AI_MODEL="$AI_MODEL" AI_API_KEY="$AI_API_KEY" MAIN_BRANCH="$MAIN_BRANCH" LAST_AI_COMMIT="$LAST_AI_COMMIT" \
    node "$AI_ANALYZER" collect-context \
    --repo-dir "$REPO_DIR" \
    --output "$CONTEXT_FILE" 2>&1 | tee -a "$LOG_FILE" || true
}

ai_select_suites() {
  if [ ! -f "$CONTEXT_FILE" ] || [ ! -f "$AI_ANALYZER" ]; then return; fi

  AI_PROVIDER="$AI_PROVIDER" AI_MODEL="$AI_MODEL" AI_API_KEY="$AI_API_KEY" \
    node "$AI_ANALYZER" select-suites \
    --context "$CONTEXT_FILE" \
    --config "${FLUTTER_DIR}/.cloud-agent.yml" \
    --output "$SELECTED_SUITES_FILE" 2>&1 | tee -a "$LOG_FILE" || true

  if [ -f "$SELECTED_SUITES_FILE" ]; then
    SELECTED_SUITES=$(jq -r '.selectedSuites | join(",")' "$SELECTED_SUITES_FILE" 2>/dev/null || echo "")
  fi
}

ai_generate_tests() {
  if [ ! -f "$CONTEXT_FILE" ] || [ ! -f "$AI_ANALYZER" ]; then return; fi

  AI_PROVIDER="$AI_PROVIDER" AI_MODEL="$AI_MODEL" AI_API_KEY="$AI_API_KEY" \
    node "$AI_ANALYZER" generate-tests \
    --context "$CONTEXT_FILE" \
    --repo-dir "$REPO_DIR" \
    --output "$GENERATED_TEST_FILE" 2>&1 | tee -a "$LOG_FILE" || true

  if [ -f "$GENERATED_TEST_FILE" ]; then
    local dest="${FLUTTER_DIR}/integration_test/ai_generated/"
    mkdir -p "$dest"
    cp "$GENERATED_TEST_FILE" "${dest}ai_generated_test.dart"

    # Inject import into app_test.dart so AI-generated tests are included in the APK
    local app_test="${FLUTTER_DIR}/integration_test/app_test.dart"
    if [ -f "$app_test" ]; then
      local import_line="import 'ai_generated/ai_generated_test.dart' as ai_generated;"
      if ! grep -qF 'ai_generated/ai_generated_test.dart' "$app_test"; then
        echo "[AI] Injecting AI-generated test import into app_test.dart"
        # Add import at the top (after existing imports)
        sed -i "/^import /a\\$import_line" "$app_test"
        # Add call in main() body — find the last test group/call and append after it
        # We look for the closing of main() and insert before it
        if grep -qF 'ai_generated.main()' "$app_test"; then
          echo "[AI] ai_generated.main() call already exists"
        else
          # Insert ai_generated.main() before the last closing brace of the file
          sed -i '$ s/}/  ai_generated.main();\n}/' "$app_test"
          echo "[AI] Injected ai_generated.main() call into app_test.dart"
        fi
      else
        echo "[AI] app_test.dart already imports AI-generated tests"
      fi
    else
      echo "[AI] WARNING: app_test.dart not found at ${app_test} — AI tests won't run in FTL"
    fi
  fi
}

commit_generated_tests() {
  if [ -z "${GIT_PUSH_TOKEN:-}" ]; then
    echo "[AI] GIT_PUSH_TOKEN not set -- skipping commit and MR creation"
    return 0
  fi

  local generated_dart="${FLUTTER_DIR}/integration_test/ai_generated/ai_generated_test.dart"
  if [ ! -f "$generated_dart" ]; then
    echo "[AI] No generated tests found -- skipping commit and MR creation"
    return 0
  fi

  local branch_name="ai-tests/${RUN_ID}"
  local gitlab_host
  gitlab_host=$(echo "$REPO_URL" | sed -n 's|https://[^@]*@\([^/]*\)/.*|\1|p')
  local project_path="confianca%2Fconfianca-app"
  local push_url
  push_url=$(echo "$REPO_URL" | sed "s|https://[^@]*@|https://cloud-agent-push:${GIT_PUSH_TOKEN}@|")

  (
    cd "$REPO_DIR"
    git config user.email "cloud-agent@confianca.app"
    git config user.name "Cloud Agent"
    git checkout -b "$branch_name"
    git add ${PROJECT_SUBDIR:+${PROJECT_SUBDIR}/}integration_test/ai_generated/
    git commit -m "test(ai): generated tests for ${REPO_BRANCH} [run ${RUN_ID:0:8}]"
    git push "$push_url" "$branch_name"
  ) 2>&1 | tee -a "$LOG_FILE" || {
    echo "[AI] Failed to commit/push generated tests -- continuing"
    cd "$RUN_DIR"
    return 0
  }

  echo "[AI] Pushed branch ${branch_name} to ${gitlab_host}"
  mkdir -p "${AI_DIR}"
  echo "$branch_name" > "${AI_DIR}/pushed-branch.txt"

  local mr_title="test(ai): generated tests for ${REPO_BRANCH} [run ${RUN_ID:0:8}]"
  local mr_response
  mr_response=$(curl -fsSL -X POST \
    "https://${gitlab_host}/api/v4/projects/${project_path}/merge_requests" \
    -H "PRIVATE-TOKEN: ${GIT_PUSH_TOKEN}" \
    -H "Content-Type: application/json" \
    -d "$(jq -n \
      --arg source_branch "$branch_name" \
      --arg target_branch "homolog" \
      --arg title "$mr_title" \
      --argjson remove_source_branch true \
      --arg labels "ai-generated" \
      '{source_branch: $source_branch, target_branch: $target_branch, title: $title, remove_source_branch: $remove_source_branch, labels: $labels}')" \
    2>&1) || {
    echo "[AI] Failed to create GitLab MR -- continuing"
    cd "$RUN_DIR"
    return 0
  }

  local mr_url
  mr_url=$(echo "$mr_response" | jq -r '.web_url // ""' 2>/dev/null || echo "")
  if [ -n "$mr_url" ]; then
    echo "$mr_url" > "${AI_DIR}/mr-url.txt"
    echo "[AI] MR created: ${mr_url}"
  else
    echo "[AI] MR creation response did not contain web_url"
  fi

  cd "$RUN_DIR"
  return 0
}

ai_generate_report() {
  if [ ! -f "$AI_ANALYZER" ]; then return; fi

  # Use ftl-results.json as the results source instead of test.log
  local results_source="${FTL_RESULTS_FILE}"
  if [ ! -f "$results_source" ]; then
    results_source="${LOGS_DIR}/test.log"
  fi

  AI_PROVIDER="$AI_PROVIDER" AI_MODEL="$AI_MODEL" AI_API_KEY="$AI_API_KEY" \
    node "$AI_ANALYZER" analyze-report \
    --context "$CONTEXT_FILE" \
    --results "$results_source" \
    --output "$REPORT_FILE" 2>&1 | tee -a "$LOG_FILE" || true

  if [ -f "$REPORT_FILE" ]; then
    local preview
    preview=$(head -c 500 "$REPORT_FILE")
    notify_telegram "📋 *AI Test Report*
${preview}
*Run ID:* \`${RUN_ID}\`"
  fi
}

# ---------------------------------------------------------------------------
# Setup execution (for flutter pub get and similar pre-build steps)
# ---------------------------------------------------------------------------

run_setup() {
  if [ -z "$SETUP_CMD" ]; then
    echo "No setup command configured — skipping."
    return
  fi

  echo "=== Running setup ==="
  # Run from FLUTTER_DIR — already the Flutter project root
  (cd "$FLUTTER_DIR" && bash -c "$SETUP_CMD") 2>&1 | tee "${LOGS_DIR}/setup.log"
  local rc=${PIPESTATUS[0]}
  if [ "$rc" -ne 0 ]; then
    echo "Setup failed with exit code $rc"
    return "$rc"
  fi
}

# ---------------------------------------------------------------------------
# APK build
# ---------------------------------------------------------------------------

build_apks() {
  echo "[STEP] Building APKs for Firebase Test Lab..."

  # FTL always uses the consolidated entry point (app_test.dart) which registers
  # ALL integration tests. AI suite selection is used for metadata/reporting only,
  # NOT for changing the --target. Changing --target causes FTL to only embed a
  # single flow file, and if that flow's tests are all skipped (e.g. missing
  # credentials), FTL reports 0 test cases and FAILURE.
  local integration_test_file="integration_test/app_test.dart"

  echo "[BUILD] Target integration test file: ${integration_test_file}"

  # pub get first
  (cd "$FLUTTER_DIR" && fvm flutter pub get) 2>&1 | tee "${LOGS_DIR}/pub-get.log"

  # Build app APK with integration test target embedded via flutter build.
  # This is critical: flutter build apk --target=<test> embeds the Dart test code
  # as the entry point. Using gradlew -Ptarget alone does NOT work reliably.
  echo "[BUILD] Building app APK with integration test target..."

  # Pass test credentials via --dart-define if available (compile-time constants
  # for String.fromEnvironment). Without these, testCredentials.isConfigured is
  # false and most tests are skipped.
  local dart_defines=""
  if [ -n "${E2E_TEST_CPF:-}" ]; then
    dart_defines="--dart-define=E2E_TEST_CPF=${E2E_TEST_CPF}"
    dart_defines="${dart_defines} --dart-define=E2E_TEST_PASSWORD=${E2E_TEST_PASSWORD:-}"
    [ -n "${E2E_TEST_DOB:-}" ] && dart_defines="${dart_defines} --dart-define=E2E_TEST_DOB=${E2E_TEST_DOB}"
    [ -n "${E2E_TEST_PHONE:-}" ] && dart_defines="${dart_defines} --dart-define=E2E_TEST_PHONE=${E2E_TEST_PHONE}"
    echo "[BUILD] Test credentials configured via --dart-define (CPF=***${E2E_TEST_CPF: -4})"
  else
    echo "[BUILD] WARNING: E2E_TEST_CPF not set — most tests will be skipped (only smoke test runs)"
  fi

  # shellcheck disable=SC2086
  (cd "$FLUTTER_DIR" && fvm flutter build apk --debug --flavor dev \
    --target="${integration_test_file}" $dart_defines) \
    2>&1 | tee "${LOGS_DIR}/flutter-build.log"

  # Build test APK (thin instrumentation runner with MainActivityTest.java)
  if [ -f "$FLUTTER_DIR/android/gradlew" ]; then
    echo "[BUILD] Building test APK via gradlew..."
    (cd "$FLUTTER_DIR/android" && ./gradlew app:assembleDevDebugAndroidTest \
      --no-daemon) \
      2>&1 | tee "${LOGS_DIR}/build-test.log"
  else
    echo "ERROR: gradlew not found after flutter build"
    exit 1
  fi

  # Find APKs — prefer dev flavor, fall back to any flavor
  APP_APK=$(find "$FLUTTER_DIR/build/app/outputs/apk" -path "*/dev/*" -name "*.apk" ! -name "*androidTest*" -type f | head -1)
  [ -z "$APP_APK" ] && APP_APK=$(find "$FLUTTER_DIR/build/app/outputs/apk" -name "*.apk" ! -name "*androidTest*" -type f | head -1)
  TEST_APK=$(find "$FLUTTER_DIR/build/app/outputs/apk" -path "*/dev/*" -name "*androidTest*.apk" -type f | head -1)
  [ -z "$TEST_APK" ] && TEST_APK=$(find "$FLUTTER_DIR/build/app/outputs/apk" -name "*androidTest*.apk" -type f | head -1)

  if [ ! -f "$APP_APK" ]; then
    echo "ERROR: App APK not found at ${APP_APK} — build failed"
    exit 1
  fi
  if [ ! -f "$TEST_APK" ]; then
    echo "ERROR: Test APK not found at ${TEST_APK} — build failed"
    exit 1
  fi

  echo "[BUILD] App APK: $(du -sh "$APP_APK" | cut -f1)"
  echo "[BUILD] Test APK: $(du -sh "$TEST_APK" | cut -f1)"
}

# These variables are populated by build_apks() and used by upload_apks() and send_ftl_trigger()
APP_APK=""
TEST_APK=""

upload_apks() {
  echo "[STEP] Uploading APKs to S3..."
  aws s3 cp "$APP_APK" \
    "s3://${S3_BUCKET}/${RUN_ID}/apk/app-debug.apk" \
    --region "$AWS_REGION"
  aws s3 cp "$TEST_APK" \
    "s3://${S3_BUCKET}/${RUN_ID}/apk/app-debug-androidTest.apk" \
    --region "$AWS_REGION"
  echo "[STEP] APKs uploaded to s3://${S3_BUCKET}/${RUN_ID}/apk/"
}

# ---------------------------------------------------------------------------
# FTL trigger + polling
# ---------------------------------------------------------------------------

send_ftl_trigger() {
  if [ -z "$RESULT_QUEUE_URL" ]; then
    echo "[FTL] RESULT_QUEUE_URL not set — cannot send FTL trigger"
    exit 1
  fi

  echo "[STEP] Signaling Lambda to trigger Firebase Test Lab..."
  local ai_tests_branch=""
  local ai_tests_mr_url=""
  [ -f "${ARTIFACTS_DIR}/ai/pushed-branch.txt" ] && ai_tests_branch=$(cat "${ARTIFACTS_DIR}/ai/pushed-branch.txt")
  [ -f "${ARTIFACTS_DIR}/ai/mr-url.txt" ] && ai_tests_mr_url=$(cat "${ARTIFACTS_DIR}/ai/mr-url.txt")

  local ftl_request
  ftl_request=$(jq -n \
    --arg type "ftl-trigger" \
    --arg runId "$RUN_ID" \
    --arg appApkKey "${RUN_ID}/apk/app-debug.apk" \
    --arg testApkKey "${RUN_ID}/apk/app-debug-androidTest.apk" \
    --arg selectedSuites "${SELECTED_SUITES:-all}" \
    --arg branch "$REPO_BRANCH" \
    --arg testSuite "$TEST_SUITE" \
    --arg s3Prefix "s3://${S3_BUCKET}/${RUN_ID}/" \
    --arg headCommit "${HEAD_COMMIT:-}" \
    --arg aiTestsBranch "$ai_tests_branch" \
    --arg aiTestsMrUrl "$ai_tests_mr_url" \
    '{type: $type, runId: $runId, appApkKey: $appApkKey, testApkKey: $testApkKey, selectedSuites: $selectedSuites, branch: $branch, testSuite: $testSuite, s3Prefix: $s3Prefix, headCommit: $headCommit, aiTestsBranch: $aiTestsBranch, aiTestsMrUrl: $aiTestsMrUrl}')

  aws sqs send-message \
    --queue-url "$RESULT_QUEUE_URL" \
    --message-body "$ftl_request" \
    --region "$AWS_REGION" >/dev/null
}

poll_ftl_results() {
  echo "[STEP] Waiting for Firebase Test Lab results..."
  local ftl_results_s3_key="runs/${RUN_ID}/ftl-results.json"
  local ftl_timeout=1800  # 30 min
  local ftl_elapsed=0

  while [ "$ftl_elapsed" -lt "$ftl_timeout" ]; do
    if aws s3 cp \
        "s3://${S3_BUCKET}/${ftl_results_s3_key}" \
        "$FTL_RESULTS_FILE" \
        --region "$AWS_REGION" 2>/dev/null; then
      echo "[FTL] Results received after ${ftl_elapsed}s"
      break
    fi
    sleep 30
    ftl_elapsed=$((ftl_elapsed + 30))
    echo "[FTL] Waiting for results... (${ftl_elapsed}s elapsed)"
    s3_upload_log
  done

  if [ ! -f "$FTL_RESULTS_FILE" ]; then
    echo "ERROR: FTL results not received after ${ftl_timeout}s — timeout"
    exit 1
  fi

  local ftl_state
  ftl_state=$(jq -r '.state // "UNKNOWN"' "$FTL_RESULTS_FILE" 2>/dev/null || echo "UNKNOWN")
  local ftl_passed
  ftl_passed=$(jq -r '.passed // false' "$FTL_RESULTS_FILE" 2>/dev/null || echo "false")
  local ftl_details
  ftl_details=$(jq -r '.details // ""' "$FTL_RESULTS_FILE" 2>/dev/null || echo "")

  echo "[FTL] State: ${ftl_state} | Passed: ${ftl_passed}"
  echo "[FTL] Details: ${ftl_details}"
}

download_ftl_artifacts() {
  local ftl_gcs_dir
  ftl_gcs_dir=$(jq -r '.gcsResultsDir // ""' "$FTL_RESULTS_FILE" 2>/dev/null || echo "")

  if [ -n "$ftl_gcs_dir" ] && command -v gsutil >/dev/null 2>&1; then
    echo "[FTL] Downloading artifacts from ${ftl_gcs_dir}..."
    gsutil -m cp -r "${ftl_gcs_dir}*" "$FTL_DIR" 2>/dev/null || true
    echo "[FTL] Artifacts downloaded to ${FTL_DIR}"
  else
    echo "[FTL] gsutil not available or no GCS dir — skipping artifact download"
  fi
}

# ---------------------------------------------------------------------------
# Process helpers
# ---------------------------------------------------------------------------

stop_process() {
  local pid="$1"
  local signal="${2:-TERM}"

  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
    kill "-$signal" "$pid" 2>/dev/null || kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  fi
}

# ---------------------------------------------------------------------------
# Results & artifacts
# ---------------------------------------------------------------------------

write_results() {
  local exit_code="$1"
  local duration
  local finished_at
  local status
  local instance_id

  duration=$(( $(date +%s) - START_EPOCH ))
  finished_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  status="failed"
  if [ "$exit_code" -eq 0 ]; then
    status="completed"
  fi

  instance_id=$(instance_metadata instance-id)

  jq -n \
    --arg runId "$RUN_ID" \
    --arg branch "$REPO_BRANCH" \
    --arg testSuite "$TEST_SUITE" \
    --arg startedAt "$STARTED_AT" \
    --arg finishedAt "$finished_at" \
    --arg status "$status" \
    --arg instanceId "$instance_id" \
    --argjson durationSeconds "$duration" \
    '{runId: $runId, branch: $branch, testSuite: $testSuite, startedAt: $startedAt, finishedAt: $finishedAt, status: $status, instanceId: $instanceId, durationSeconds: $durationSeconds}' > "$METADATA_FILE"

  jq -n \
    --arg runId "$RUN_ID" \
    --arg testSuite "$TEST_SUITE" \
    --arg status "$status" \
    --argjson exitCode "$exit_code" \
    '{runId: $runId, testSuite: $testSuite, status: $status, exitCode: $exitCode}' > "$RESULTS_FILE"
}

upload_artifacts() {
  aws s3 sync "$ARTIFACTS_DIR" "s3://${S3_BUCKET}/${RUN_ID}/" --region "$AWS_REGION"
}

send_result() {
  local exit_code="$1"
  local duration
  local finished_at
  local status
  local message_body

  if [ -z "$RESULT_QUEUE_URL" ]; then
    return
  fi

  duration=$(( $(date +%s) - START_EPOCH ))
  finished_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  status="failed"
  if [ "$exit_code" -eq 0 ]; then
    status="completed"
  fi

  local ai_tests_branch=""
  local ai_tests_mr_url=""
  [ -f "${ARTIFACTS_DIR}/ai/pushed-branch.txt" ] && ai_tests_branch=$(cat "${ARTIFACTS_DIR}/ai/pushed-branch.txt")
  [ -f "${ARTIFACTS_DIR}/ai/mr-url.txt" ] && ai_tests_mr_url=$(cat "${ARTIFACTS_DIR}/ai/mr-url.txt")

  message_body=$(jq -n \
    --arg runId "$RUN_ID" \
    --arg branch "$REPO_BRANCH" \
    --arg testSuite "$TEST_SUITE" \
    --arg status "$status" \
    --arg finishedAt "$finished_at" \
    --arg s3Prefix "s3://${S3_BUCKET}/${RUN_ID}/" \
    --arg selectedSuites "${SELECTED_SUITES:-all}" \
    --arg aiReport "s3://${S3_BUCKET}/${RUN_ID}/ai/report.md" \
    --arg aiTestsBranch "$ai_tests_branch" \
    --arg aiTestsMrUrl "$ai_tests_mr_url" \
    --argjson durationSeconds "$duration" \
    '{runId: $runId, branch: $branch, testSuite: $testSuite, status: $status, finishedAt: $finishedAt, durationSeconds: $durationSeconds, s3Prefix: $s3Prefix, selectedSuites: $selectedSuites, aiReport: $aiReport, aiTestsBranch: $aiTestsBranch, aiTestsMrUrl: $aiTestsMrUrl}')

  aws sqs send-message \
    --queue-url "$RESULT_QUEUE_URL" \
    --message-body "$message_body" \
    --region "$AWS_REGION" >/dev/null
}

terminate_instance() {
  local instance_id

  instance_id=$(instance_metadata instance-id)
  if [ -n "$instance_id" ]; then
    aws ec2 terminate-instances --instance-ids "$instance_id" --region "$AWS_REGION" >/dev/null || true
  fi
}

# ---------------------------------------------------------------------------
# Finalize — cleanup, upload, report, terminate
# ---------------------------------------------------------------------------

finalize() {
  local exit_code="$1"
  local duration
  local status_emoji

  set +e
  trap - EXIT

  # Upload log immediately so we have diagnostics even if finalize fails
  echo "=== finalize called with exit_code=${exit_code} ==="
  s3_upload_log

  duration=$(( $(date +%s) - START_EPOCH ))
  if [ "$exit_code" -eq 0 ]; then
    status_emoji="✅ completed"
  else
    status_emoji="❌ failed (exit code: ${exit_code})"
  fi

  write_results "$exit_code"
  upload_artifacts
  send_result "$exit_code"
  terminate_instance
  exit "$exit_code"
}

# Replace early log-only trap with full finalize trap
trap 'finalize "$?"' EXIT

# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

echo "[STEP] clone_repo"
clone_repo
HEAD_COMMIT=$(cd "$REPO_DIR" && git rev-parse HEAD)
echo "[STEP] clone_repo done — HEAD=$HEAD_COMMIT"
s3_upload_log

# Download env config files (gitignored, needed at build time)
echo "[STEP] download_env_configs"
for env_file in .env.dev.json .env.hml.json .env.prod.json; do
  if aws s3 cp "s3://${S3_BUCKET}/bootstrap/${env_file}" "${FLUTTER_DIR}/${env_file}" --region "$AWS_REGION" 2>/dev/null; then
    echo "[ENV] Downloaded ${env_file}"
  else
    echo "[ENV] ${env_file} not found in S3 — skipping"
  fi
done
# Download google-services.json per flavor (gitignored, needed for Firebase)
for flavor in dev hml prod; do
  local_dest="${FLUTTER_DIR}/android/app/src/${flavor}/google-services.json"
  mkdir -p "$(dirname "$local_dest")"
  if aws s3 cp "s3://${S3_BUCKET}/bootstrap/google-services-${flavor}.json" "$local_dest" --region "$AWS_REGION" 2>/dev/null; then
    echo "[ENV] Downloaded google-services.json for ${flavor}"
  else
    echo "[ENV] google-services-${flavor}.json not found in S3 — skipping"
  fi
done
s3_upload_log

# Patch build.gradle to fix androidTest dependency version conflicts.
# Flutter's integration_test plugin provides androidx.test:runner and espresso-core
# at versions matching the main classpath. Explicit androidTestImplementation lines
# requesting newer versions (e.g. 1.5.2 vs 1.2.0) cause Gradle consistent-resolution
# failures. Removing them lets integration_test's transitive deps satisfy everything.
echo "[PATCH] Fixing androidTest dependency conflicts in build.gradle..."
if [ -f "$FLUTTER_DIR/android/app/build.gradle" ]; then
  sed -i '/androidTestImplementation.*androidx\.test:runner/d' "$FLUTTER_DIR/android/app/build.gradle"
  sed -i '/androidTestImplementation.*androidx\.test\.espresso:espresso-core/d' "$FLUTTER_DIR/android/app/build.gradle"
  echo "[PATCH] Removed explicit androidTestImplementation deps (using integration_test transitive deps)"

  # Ensure integration_test project dep is present — this bundles FlutterTestRunner
  # into the test APK. Without it, the test APK has MainActivityTest but no runner,
  # so AndroidJUnitRunner finds 0 test classes.
  if ! grep -q "androidTestImplementation project(':integration_test')" "$FLUTTER_DIR/android/app/build.gradle"; then
    # Use line-number addressing (not pattern matching) for reliable injection.
    # Find the LAST 'dependencies {' line (the app dependencies block).
    dep_line_num=$(grep -n 'dependencies[[:space:]]*{' "$FLUTTER_DIR/android/app/build.gradle" | tail -1 | cut -d: -f1)
    if [ -n "$dep_line_num" ]; then
      sed -i "${dep_line_num}a\\    androidTestImplementation project(':integration_test')" "$FLUTTER_DIR/android/app/build.gradle"
      echo "[PATCH] Added androidTestImplementation project(':integration_test') after line ${dep_line_num}"
    else
      echo "[PATCH] WARNING: Could not find 'dependencies {' block — adding at end of file"
      echo "dependencies { androidTestImplementation project(':integration_test') }" >> "$FLUTTER_DIR/android/app/build.gradle"
    fi
    # Verify injection
    if grep -q "androidTestImplementation project(':integration_test')" "$FLUTTER_DIR/android/app/build.gradle"; then
      echo "[PATCH] Verified: androidTestImplementation project(':integration_test') is present"
    else
      echo "[PATCH] ERROR: injection failed — androidTestImplementation not found after patching"
    fi
  else
    echo "[PATCH] androidTestImplementation project(':integration_test') already present"
  fi
fi

# Inject MainActivityTest.java if missing — required for FTL instrumentation tests.
# FlutterTestRunner bridges AndroidJUnitRunner → Flutter engine so the embedded Dart
# integration test code actually executes. Without this class, FTL finds 0 test cases.
echo "[PATCH] Ensuring MainActivityTest.java exists for FTL..."
MAIN_ACTIVITY=$(find "$FLUTTER_DIR/android/app/src/main" -name "MainActivity.*" -type f | head -1)
if [ -n "$MAIN_ACTIVITY" ]; then
  # Extract Java/Kotlin package from the existing MainActivity source
  APP_PACKAGE=$(grep -oP '^\s*package\s+\K[\w.]+' "$MAIN_ACTIVITY" | head -1)
  echo "[PATCH] Detected app package: ${APP_PACKAGE}"
  TEST_DIR="$FLUTTER_DIR/android/app/src/androidTest/java/$(echo "$APP_PACKAGE" | tr '.' '/')"
  if [ ! -f "$TEST_DIR/MainActivityTest.java" ]; then
    mkdir -p "$TEST_DIR"
    cat > "$TEST_DIR/MainActivityTest.java" <<JAVAEOF
package ${APP_PACKAGE};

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
JAVAEOF
    echo "[PATCH] Created MainActivityTest.java at ${TEST_DIR}"
  else
    echo "[PATCH] MainActivityTest.java already exists"
  fi
else
  echo "[PATCH] WARNING: Could not find MainActivity — cannot create test class"
fi

# Ensure build.gradle has testInstrumentationRunner (needed for FTL)
if [ -f "$FLUTTER_DIR/android/app/build.gradle" ]; then
  if ! grep -q 'testInstrumentationRunner' "$FLUTTER_DIR/android/app/build.gradle"; then
    echo "[PATCH] Adding testInstrumentationRunner to build.gradle..."
    sed -i '/defaultConfig\s*{/a\        testInstrumentationRunner "androidx.test.runner.AndroidJUnitRunner"' \
      "$FLUTTER_DIR/android/app/build.gradle"
    echo "[PATCH] Added testInstrumentationRunner"
  else
    echo "[PATCH] testInstrumentationRunner already configured"
  fi
fi
s3_upload_log

echo "[STEP] read_config"
read_config
echo "[STEP] read_config done — SETUP_CMD=$(echo "$SETUP_CMD" | head -1) TEST_CMD=$(echo "$TEST_CMD" | head -1)"
s3_upload_log

# AI Phase 1: understand the changes
echo "[STEP] collect_context"
collect_context
echo "[STEP] ai_select_suites"
ai_select_suites
echo "[STEP] ai_generate_tests"
ai_generate_tests
echo "[STEP] commit_generated_tests"
commit_generated_tests
s3_upload_log

# Run any pre-build setup (e.g. flutter pub get, code generation)
echo "[STEP] run_setup"
run_setup
echo "[STEP] run_setup done"
s3_upload_log

# Build APKs (app + instrumentation test)
echo "[STEP] build_apks"
build_apks
echo "[STEP] build_apks done"
s3_upload_log

# Upload APKs to S3 for Lambda to pick up and transfer to GCS
echo "[STEP] upload_apks"
upload_apks
echo "[STEP] upload_apks done"
s3_upload_log

# Send SQS message to trigger Firebase Test Lab via Lambda
echo "[STEP] send_ftl_trigger"
send_ftl_trigger
echo "[STEP] send_ftl_trigger done"
s3_upload_log

# Wait for FTL to complete (Lambda writes ftl-results.json to S3)
echo "[STEP] poll_ftl_results"
poll_ftl_results
echo "[STEP] poll_ftl_results done"
s3_upload_log

# Download FTL artifacts (video, logs, XML) if gsutil is available
echo "[STEP] download_ftl_artifacts"
download_ftl_artifacts
echo "[STEP] download_ftl_artifacts done"
s3_upload_log

# AI Phase 2: generate report from FTL results
echo "[STEP] ai_generate_report"
ai_generate_report
echo "[STEP] ai_generate_report done"
s3_upload_log

# Determine exit code from FTL results
FTL_PASSED=$(jq -r '.passed // false' "$FTL_RESULTS_FILE" 2>/dev/null || echo "false")
if [ "$FTL_PASSED" = "true" ]; then
  exit 0
else
  exit 1
fi
