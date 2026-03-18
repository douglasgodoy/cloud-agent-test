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
      return 1
    fi
  done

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

  AI_PROVIDER="$AI_PROVIDER" AI_MODEL="$AI_MODEL" AI_API_KEY="$AI_API_KEY" MAIN_BRANCH="$MAIN_BRANCH" \
    node "$AI_ANALYZER" collect-context \
    --repo-dir "$REPO_DIR" \
    --output "$CONTEXT_FILE" 2>&1 | tee -a "$LOG_FILE" || true
}

ai_select_suites() {
  if [ ! -f "$CONTEXT_FILE" ] || [ ! -f "$AI_ANALYZER" ]; then return; fi

  AI_PROVIDER="$AI_PROVIDER" AI_MODEL="$AI_MODEL" AI_API_KEY="$AI_API_KEY" \
    node "$AI_ANALYZER" select-suites \
    --context "$CONTEXT_FILE" \
    --config "${REPO_DIR}/.cloud-agent.yml" \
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
    local dest="${REPO_DIR}/integration_test/ai_generated/"
    mkdir -p "$dest"
    cp "$GENERATED_TEST_FILE" "${dest}ai_generated_test.dart"
  fi
}

commit_generated_tests() {
  if [ -z "${GIT_PUSH_TOKEN:-}" ]; then
    echo "[AI] GIT_PUSH_TOKEN not set -- skipping commit and MR creation"
    return 0
  fi

  local generated_dart="${REPO_DIR}/integration_test/ai_generated/ai_generated_test.dart"
  if [ ! -f "$generated_dart" ]; then
    echo "[AI] No generated tests found -- skipping commit and MR creation"
    return 0
  fi

  local branch_name="ai-tests/${RUN_ID}"
  local gitlab_host
  gitlab_host=$(echo "$REPO_URL" | sed -n 's|https://[^@]*@\([^/]*\)/.*|\1|p')
  local project_path="confianca%2Fconfianca"
  local push_url
  push_url=$(echo "$REPO_URL" | sed "s|https://[^@]*@|https://cloud-agent-push:${GIT_PUSH_TOKEN}@|")

  (
    cd "$REPO_DIR"
    git config user.email "cloud-agent@confianca.app"
    git config user.name "Cloud Agent"
    git checkout -b "$branch_name"
    git add integration_test/ai_generated/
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
      --arg target_branch "develop" \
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

run_selected_suites() {
  if [ -n "$SELECTED_SUITES" ]; then
    local suite
    for suite in $(echo "$SELECTED_SUITES" | tr ',' ' '); do
      local suite_cmd
      suite_cmd=$(yq -r ".suites.\"${suite}\" // \"\"" "$CONFIG_FILE")
      if [ -n "$suite_cmd" ]; then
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

  local ai_tests_branch=""
  local ai_tests_mr_url=""
  if [ -f "${AI_DIR}/pushed-branch.txt" ]; then
    ai_tests_branch=$(cat "${AI_DIR}/pushed-branch.txt")
  fi
  if [ -f "${AI_DIR}/mr-url.txt" ]; then
    ai_tests_mr_url=$(cat "${AI_DIR}/mr-url.txt")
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
    --arg aiTestsBranch "$ai_tests_branch" \
    --arg aiTestsMrUrl "$ai_tests_mr_url" \
    --argjson durationSeconds "$duration" \
    '{runId: $runId, branch: $branch, testSuite: $testSuite, status: $status, finishedAt: $finishedAt, durationSeconds: $durationSeconds, s3Prefix: $s3Prefix, selectedSuites: $selectedSuites, aiReport: $aiReport, aiTestsBranch: $aiTestsBranch, aiTestsMrUrl: $aiTestsMrUrl}')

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

run_setup

run_selected_suites
run_generated_tests
commit_generated_tests

# AI Phase 2: report on results
ai_generate_report

# Teardown emulator before finalize uploads
stop_emulator
