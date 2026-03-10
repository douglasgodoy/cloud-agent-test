#!/usr/bin/env bash
set -Eeuo pipefail

# ---------------------------------------------------------------------------
# Generic cloud-agent runner
# Reads .cloud-agent.yml from the repo root for setup and test commands.
# ---------------------------------------------------------------------------

RUN_ID=${RUN_ID:-$(date +%s)}
REPO_URL=${REPO_URL:?REPO_URL is required}
REPO_BRANCH=${REPO_BRANCH:-develop}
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

# AI artifact paths
AI_DIR="${ARTIFACTS_DIR}/ai"
CONTEXT_FILE="${AI_DIR}/context.json"
SELECTED_SUITES_FILE="${AI_DIR}/selected-suites.json"
GENERATED_TEST_FILE="${AI_DIR}/generated-tests/ai_generated_test.dart"
TEST_RESULTS_FILE="${AI_DIR}/test-results.json"
REPORT_FILE="${AI_DIR}/report.md"

AI_ANALYZER=${AI_ANALYZER:-/usr/local/bin/ai-analyzer.js}
SELECTED_SUITES=""
EMULATOR_PID=""

RUN_DIR="${WORK_ROOT}/${RUN_ID}"
REPO_DIR="${RUN_DIR}/repo"
ARTIFACTS_DIR="${RUN_DIR}/artifacts"
VIDEO_DIR="${ARTIFACTS_DIR}/video"
SCREENSHOTS_DIR="${ARTIFACTS_DIR}/screenshots"
LOGS_DIR="${ARTIFACTS_DIR}/logs"
METADATA_FILE="${ARTIFACTS_DIR}/metadata.json"
RESULTS_FILE="${ARTIFACTS_DIR}/results.json"
LOG_FILE="${LOGS_DIR}/agent-runner.log"

XVFB_PID=""
FFMPEG_PID=""
START_EPOCH=$(date +%s)
STARTED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)

TELEGRAM_BOT_TOKEN=${TELEGRAM_BOT_TOKEN:-}
TELEGRAM_CHAT_ID=${TELEGRAM_CHAT_ID:-}

mkdir -p "$VIDEO_DIR" "$SCREENSHOTS_DIR" "$LOGS_DIR" "$AI_DIR" "${AI_DIR}/generated-tests"
exec > >(tee -a "$LOG_FILE") 2>&1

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
  git clone --branch "$REPO_BRANCH" --depth 1 "$REPO_URL" "$REPO_DIR"
}

# ---------------------------------------------------------------------------
# Config — reads .cloud-agent.yml via yq
# ---------------------------------------------------------------------------

CONFIG_FILE=""

read_config() {
  CONFIG_FILE="${REPO_DIR}/.cloud-agent.yml"

  if [ ! -f "$CONFIG_FILE" ]; then
    echo "ERROR: .cloud-agent.yml not found in repo root"
    exit 1
  fi

  SETUP_CMD=$(yq -r '.setup // ""' "$CONFIG_FILE")

  # Try suite-specific command first, fall back to generic .test
  TEST_CMD=$(yq -r ".suites.\"${TEST_SUITE}\" // .test // \"\"" "$CONFIG_FILE")

  if [ -z "$TEST_CMD" ]; then
    echo "ERROR: No test command found in .cloud-agent.yml (checked .suites.${TEST_SUITE} and .test)"
    exit 1
  fi
}

# ---------------------------------------------------------------------------
# Screen recording (Xvfb + ffmpeg — always)
# ---------------------------------------------------------------------------

start_recording() {
  export DISPLAY=:99
  Xvfb :99 -screen 0 1280x720x24 >"${LOGS_DIR}/xvfb.log" 2>&1 &
  XVFB_PID=$!

  ffmpeg -y -video_size 1280x720 -framerate 15 -f x11grab -i :99 \
    -codec:v libx264 -preset ultrafast \
    "${VIDEO_DIR}/test-recording.mp4" >"${LOGS_DIR}/ffmpeg.log" 2>&1 &
  FFMPEG_PID=$!
}

stop_recording() {
  stop_process "$FFMPEG_PID" INT
  stop_process "$XVFB_PID" TERM
}

# ---------------------------------------------------------------------------
# Android emulator
# ---------------------------------------------------------------------------

start_emulator() {
  if [ -z "${ANDROID_SDK_ROOT:-}" ]; then
    echo "ANDROID_SDK_ROOT not set -- skipping emulator start"
    return
  fi

  source /etc/profile.d/android-flutter.sh 2>/dev/null || true

  notify_telegram "📱 *Starting Android emulator*
*Run ID:* \`${RUN_ID}\`"

  export DISPLAY=:99

  "${ANDROID_SDK_ROOT}/emulator/emulator" \
    -avd cloud_agent_pixel4 \
    -no-audio -no-window -no-boot-anim \
    -gpu swiftshader_indirect \
    >"${LOGS_DIR}/emulator.log" 2>&1 &

  EMULATOR_PID=$!

  local BOOT_TIMEOUT=180
  local elapsed=0
  until "${ANDROID_SDK_ROOT}/platform-tools/adb" shell getprop sys.boot_completed 2>/dev/null | grep -q "1"; do
    sleep 5
    elapsed=$((elapsed + 5))
    if [ "$elapsed" -ge "$BOOT_TIMEOUT" ]; then
      notify_telegram "❌ *Emulator boot timeout after ${BOOT_TIMEOUT}s*
*Run ID:* \`${RUN_ID}\`"
      return 1
    fi
  done

  notify_telegram "📱 *Emulator ready* (booted in ${elapsed}s)
*Run ID:* \`${RUN_ID}\`"
}

stop_emulator() {
  "${ANDROID_SDK_ROOT}/platform-tools/adb" emu kill 2>/dev/null || true
  stop_process "${EMULATOR_PID}" TERM
}

# ---------------------------------------------------------------------------
# AI phases
# ---------------------------------------------------------------------------

collect_context() {
  if [ ! -f "$AI_ANALYZER" ]; then
    echo "[AI] ai-analyzer.js not found at ${AI_ANALYZER} -- skipping AI phases"
    return
  fi
  notify_telegram "🔍 *Collecting change context*
*Branch:* ${REPO_BRANCH} | *Run ID:* \`${RUN_ID}\`"

  AI_PROVIDER="$AI_PROVIDER" AI_MODEL="$AI_MODEL" AI_API_KEY="$AI_API_KEY" MAIN_BRANCH="$MAIN_BRANCH" \
    node "$AI_ANALYZER" collect-context \
    --repo-dir "$REPO_DIR" \
    --output "$CONTEXT_FILE" 2>&1 | tee -a "$LOG_FILE" || true

  if [ -f "$CONTEXT_FILE" ]; then
    local n
    n=$(jq -r '.git.changedFiles | length' "$CONTEXT_FILE" 2>/dev/null || echo "?")
    notify_telegram "✅ *Context collected* (${n} changed files)
*Run ID:* \`${RUN_ID}\`"
  fi
}

ai_select_suites() {
  if [ ! -f "$CONTEXT_FILE" ] || [ ! -f "$AI_ANALYZER" ]; then return; fi
  notify_telegram "🧠 *AI selecting test suites*
*Branch:* ${REPO_BRANCH} | *Run ID:* \`${RUN_ID}\`"

  AI_PROVIDER="$AI_PROVIDER" AI_MODEL="$AI_MODEL" AI_API_KEY="$AI_API_KEY" \
    node "$AI_ANALYZER" select-suites \
    --context "$CONTEXT_FILE" \
    --config "${REPO_DIR}/.cloud-agent.yml" \
    --output "$SELECTED_SUITES_FILE" 2>&1 | tee -a "$LOG_FILE" || true

  if [ -f "$SELECTED_SUITES_FILE" ]; then
    SELECTED_SUITES=$(jq -r '.selectedSuites | join(",")' "$SELECTED_SUITES_FILE" 2>/dev/null || echo "")
    local reason
    reason=$(jq -r '.reasoning' "$SELECTED_SUITES_FILE" 2>/dev/null || echo "")
    notify_telegram "✅ *Suites selected:* \`${SELECTED_SUITES:-all}\`
_${reason}_
*Run ID:* \`${RUN_ID}\`"
  fi
}

ai_generate_tests() {
  if [ ! -f "$CONTEXT_FILE" ] || [ ! -f "$AI_ANALYZER" ]; then return; fi
  notify_telegram "✍️ *AI generating Dart integration test*
*Run ID:* \`${RUN_ID}\`"

  AI_PROVIDER="$AI_PROVIDER" AI_MODEL="$AI_MODEL" AI_API_KEY="$AI_API_KEY" \
    node "$AI_ANALYZER" generate-tests \
    --context "$CONTEXT_FILE" \
    --repo-dir "$REPO_DIR" \
    --output "$GENERATED_TEST_FILE" 2>&1 | tee -a "$LOG_FILE" || true

  if [ -f "$GENERATED_TEST_FILE" ]; then
    local dest="${REPO_DIR}/integration_test/ai_generated/"
    mkdir -p "$dest"
    cp "$GENERATED_TEST_FILE" "${dest}ai_generated_test.dart"
    notify_telegram "✅ *Test generated:* \`ai_generated_test.dart\`
*Run ID:* \`${RUN_ID}\`"
  fi
}

run_selected_suites() {
  if [ -n "$SELECTED_SUITES" ]; then
    local suite
    for suite in $(echo "$SELECTED_SUITES" | tr ',' ' '); do
      local suite_cmd
      suite_cmd=$(yq -r ".suites.\"${suite}\" // \"\"" "$CONFIG_FILE")
      if [ -n "$suite_cmd" ]; then
        notify_telegram "🧪 *Running suite:* \`${suite}\`
*Run ID:* \`${RUN_ID}\`"
        (cd "$REPO_DIR" && bash -c "$suite_cmd") 2>&1 | tee -a "${LOGS_DIR}/test.log"
      fi
    done
  else
    run_tests
  fi
}

run_generated_tests() {
  local generated_dart="${REPO_DIR}/integration_test/ai_generated/ai_generated_test.dart"
  if [ ! -f "$generated_dart" ]; then
    echo "[AI] No generated test found -- skipping"
    return
  fi
  notify_telegram "🤖 *Running AI-generated tests*
*Run ID:* \`${RUN_ID}\`"

  local flavor
  flavor=$(yq -r '.ai.generate_tests.flavor // "dev"' "${REPO_DIR}/.cloud-agent.yml" 2>/dev/null || echo "dev")

  (cd "$REPO_DIR" && fvm flutter test \
    "integration_test/ai_generated/ai_generated_test.dart" \
    "--flavor" "${flavor}" \
    "--machine") \
    2>&1 | tee -a "${LOGS_DIR}/test.log" || true
}

ai_generate_report() {
  if [ ! -f "$AI_ANALYZER" ]; then return; fi
  notify_telegram "📊 *AI analyzing test results*
*Run ID:* \`${RUN_ID}\`"

  AI_PROVIDER="$AI_PROVIDER" AI_MODEL="$AI_MODEL" AI_API_KEY="$AI_API_KEY" \
    node "$AI_ANALYZER" analyze-report \
    --context "$CONTEXT_FILE" \
    --results "${LOGS_DIR}/test.log" \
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
# Setup & test execution
# ---------------------------------------------------------------------------

run_setup() {
  if [ -z "$SETUP_CMD" ]; then
    echo "No setup command configured — skipping."
    return
  fi

  echo "=== Running setup ==="
  (cd "$REPO_DIR" && bash -c "$SETUP_CMD") 2>&1 | tee "${LOGS_DIR}/setup.log"
  local rc=${PIPESTATUS[0]}
  if [ "$rc" -ne 0 ]; then
    echo "Setup failed with exit code $rc"
    return "$rc"
  fi
}

run_tests() {
  echo "=== Running tests (suite: ${TEST_SUITE}) ==="
  (cd "$REPO_DIR" && bash -c "$TEST_CMD") 2>&1 | tee "${LOGS_DIR}/test.log"
  return ${PIPESTATUS[0]}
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

  message_body=$(jq -n \
    --arg runId "$RUN_ID" \
    --arg branch "$REPO_BRANCH" \
    --arg testSuite "$TEST_SUITE" \
    --arg status "$status" \
    --arg finishedAt "$finished_at" \
    --arg s3Prefix "s3://${S3_BUCKET}/${RUN_ID}/" \
    --arg selectedSuites "${SELECTED_SUITES:-all}" \
    --arg aiReport "s3://${S3_BUCKET}/${RUN_ID}/ai/report.md" \
    --argjson durationSeconds "$duration" \
    '{runId: $runId, branch: $branch, testSuite: $testSuite, status: $status, finishedAt: $finishedAt, durationSeconds: $durationSeconds, s3Prefix: $s3Prefix, selectedSuites: $selectedSuites, aiReport: $aiReport}')

  aws sqs send-message --queue-url "$RESULT_QUEUE_URL" --message-body "$message_body" --region "$AWS_REGION" >/dev/null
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

  duration=$(( $(date +%s) - START_EPOCH ))
  if [ "$exit_code" -eq 0 ]; then
    status_emoji="✅ completed"
  else
    status_emoji="❌ failed (exit code: ${exit_code})"
  fi

  # c5.xlarge = $0.17/hr
  local cost
  cost=$(echo "scale=4; ${duration} * 0.17 / 3600" | bc)

  notify_telegram "🏁 *Tests finished*
*Branch:* ${REPO_BRANCH} | *Suite:* ${TEST_SUITE}
*Status:* ${status_emoji}
*Duration:* $((duration / 60))m $((duration % 60))s
*Estimated cost:* \$${cost}
*Run ID:* \`${RUN_ID}\`

⬆️ Uploading artifacts..."

  stop_recording
  write_results "$exit_code"
  upload_artifacts
  send_result "$exit_code"
  terminate_instance
  exit "$exit_code"
}

trap 'finalize "$?"' EXIT

# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

notify_telegram "📦 *Cloning repo*
*Branch:* ${REPO_BRANCH}
*Suite:* ${TEST_SUITE}
*Run ID:* \`${RUN_ID}\`"

clone_repo
read_config

# AI Phase 1: understand the changes
collect_context
ai_select_suites
ai_generate_tests

# Start Android emulator (after AI phases to save boot time)
start_emulator

# Start screen recording (mirrors emulator display)
start_recording

notify_telegram "⚙️ *Running setup*
*Branch:* ${REPO_BRANCH} | *Run ID:* \`${RUN_ID}\`
\`\`\`
${SETUP_CMD:-no setup configured}
\`\`\`"

run_setup

notify_telegram "🧪 *Running tests*
*Branch:* ${REPO_BRANCH} | *Suites:* ${SELECTED_SUITES:-all}
*Run ID:* \`${RUN_ID}\`"

run_selected_suites
run_generated_tests

# AI Phase 2: report on results
ai_generate_report

# Teardown emulator before finalize uploads
stop_emulator
