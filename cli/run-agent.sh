#!/usr/bin/env bash
set -euo pipefail

# ---------------------------------------------------------------------------
# run-agent.sh — Dispatch cloud test agents via the orchestrator API
# ---------------------------------------------------------------------------

readonly RED='\033[0;31m'
readonly GREEN='\033[0;32m'
readonly YELLOW='\033[0;33m'
readonly NC='\033[0m' # No Color

# ── helpers ----------------------------------------------------------------

err()  { printf "${RED}error:${NC} %s\n" "$*" >&2; }
info() { printf "${GREEN}%s${NC}\n" "$*"; }
warn() { printf "${YELLOW}%s${NC}\n" "$*"; }

usage() {
  cat <<EOF
Usage: $(basename "$0") --branch <branch> [OPTIONS]

Dispatch a cloud test agent and optionally watch its progress.

Required arguments:
  --branch    <branch>      Git branch to test

Optional arguments:
  --suite     <suite>       Test suite name (default: "all")
  --ami       <ami-id>      Override AMI ID for the agent
  --watch                   Poll status until completion (~10 min timeout)
  --help                    Show this help message

Required environment variables:
  ORCHESTRATOR_URL   Base URL of the orchestrator API
  AGENT_TOKEN        Bearer token for authentication

Examples:
  $(basename "$0") --branch develop --suite login
  $(basename "$0") --branch develop --watch
EOF
  exit 0
}

check_deps() {
  local missing=()
  for cmd in curl jq; do
    if ! command -v "$cmd" &>/dev/null; then
      missing+=("$cmd")
    fi
  done
  if (( ${#missing[@]} > 0 )); then
    err "missing required dependencies: ${missing[*]}"
    exit 1
  fi
}

# ── argument parsing -------------------------------------------------------

BRANCH=""
AMI_ID=""
SUITE="all"
WATCH=false

while (( $# > 0 )); do
  case "$1" in
    --branch)
      [[ -z "${2:-}" ]] && { err "--branch requires a value"; exit 1; }
      BRANCH="$2"; shift 2 ;;
    --ami)
      [[ -z "${2:-}" ]] && { err "--ami requires a value"; exit 1; }
      AMI_ID="$2"; shift 2 ;;
    --suite)
      [[ -z "${2:-}" ]] && { err "--suite requires a value"; exit 1; }
      SUITE="$2"; shift 2 ;;
    --watch)
      WATCH=true; shift ;;
    --help|-h)
      usage ;;
    *)
      err "unknown argument: $1"
      exit 1 ;;
  esac
done

# ── validation -------------------------------------------------------------

errors=()

[[ -z "$BRANCH" ]]   && errors+=("--branch is required")

[[ -z "${ORCHESTRATOR_URL:-}" ]] && errors+=("ORCHESTRATOR_URL environment variable is not set")
[[ -z "${AGENT_TOKEN:-}" ]]      && errors+=("AGENT_TOKEN environment variable is not set")

if (( ${#errors[@]} > 0 )); then
  for e in "${errors[@]}"; do err "$e"; done
  printf "\nRun '%s --help' for usage.\n" "$(basename "$0")" >&2
  exit 1
fi

check_deps

# Strip trailing slash from URL
ORCHESTRATOR_URL="${ORCHESTRATOR_URL%/}"

# ── dispatch agent ---------------------------------------------------------

PAYLOAD=$(jq -n \
  --arg branch "$BRANCH" \
  --arg suite "$SUITE" \
  '{branch: $branch, test_suite: $suite}')

if [ -n "$AMI_ID" ]; then
  PAYLOAD=$(printf '%s' "$PAYLOAD" | jq --arg ami "$AMI_ID" '. + {ami_id: $ami}')
fi

RESPONSE=$(curl -fsSL \
  -X POST \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer ${AGENT_TOKEN}" \
  -d "$PAYLOAD" \
  "${ORCHESTRATOR_URL}/agents/run") \
  || { err "failed to dispatch agent (POST ${ORCHESTRATOR_URL}/agents/run)"; exit 1; }

RUN_ID=$(printf '%s' "$RESPONSE" | jq -r '.runId // empty')

if [[ -z "$RUN_ID" ]]; then
  err "response did not contain a runId"
  printf '%s\n' "$RESPONSE" >&2
  exit 1
fi

info "Agent launched: ${RUN_ID}"

# ── watch mode -------------------------------------------------------------

if [[ "$WATCH" == false ]]; then
  exit 0
fi

readonly MAX_POLLS=40
readonly POLL_INTERVAL=15

for (( i = 1; i <= MAX_POLLS; i++ )); do
  sleep "$POLL_INTERVAL"

  STATUS_RESPONSE=$(curl -fsSL \
    -H "Authorization: Bearer ${AGENT_TOKEN}" \
    "${ORCHESTRATOR_URL}/agents/${RUN_ID}") \
    || { err "failed to fetch status"; continue; }

  STATUS=$(printf '%s' "$STATUS_RESPONSE" | jq -r '.status // "unknown"')
  warn "Status: ${STATUS} (poll ${i}/${MAX_POLLS})"

  case "$STATUS" in
    completed)
      info "Agent completed successfully."

      ARTIFACTS=$(curl -fsSL \
        -H "Authorization: Bearer ${AGENT_TOKEN}" \
        "${ORCHESTRATOR_URL}/agents/${RUN_ID}/artifacts" 2>/dev/null) || true

      if [[ -n "${ARTIFACTS:-}" ]]; then
        URLS=$(printf '%s' "$ARTIFACTS" | jq -r '.[] | .url // empty' 2>/dev/null) || true
        if [[ -n "${URLS:-}" ]]; then
          printf "\n"
          info "Artifacts:"
          printf '%s\n' "$URLS"
        fi
      fi

      exit 0
      ;;
    failed)
      err "Agent failed."
      exit 1
      ;;
  esac
done

err "Timed out after $((MAX_POLLS * POLL_INTERVAL)) seconds waiting for agent to finish."
exit 1
