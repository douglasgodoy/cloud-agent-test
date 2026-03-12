#!/bin/bash
set -euo pipefail

# Deploy Lambda code with Firebase Test Lab env vars.
# Preserves all existing env vars on confianca-orchestrator-results and
# sets: GCP_SA_KEY_JSON, GCP_PROJECT_ID, GCS_BUCKET.
# Also bumps the timeout of confianca-orchestrator-results to 900s (15 min).
#
# Usage:
#   GCP_SA_KEY_JSON="<base64-value>" ./scripts/deploy-lambda-ftl.sh
#
# If GCP_SA_KEY_JSON is not set in the environment, the script will prompt for it.

REGION="us-east-1"
RESULTS_FN="confianca-orchestrator-results"
GCP_PROJECT_ID="confi-admin"
GCS_BUCKET="confianca-ftl-artifacts"

# ── 1. Resolve GCP_SA_KEY_JSON ──────────────────────────────────────────────
if [[ -z "${GCP_SA_KEY_JSON:-}" ]]; then
  echo "GCP_SA_KEY_JSON is not set."
  read -rsp "Paste the base64-encoded service account key and press Enter: " GCP_SA_KEY_JSON
  echo ""
fi

# ── 2. Build Lambda bundle ───────────────────────────────────────────────────
echo "[1/3] Building Lambda..."
cd "$(dirname "$0")/../orchestrator"
npm run build
zip -j dist/handler.zip dist/handler.js
cd - > /dev/null

ZIPFILE="fileb://$(realpath "$(dirname "$0")/../orchestrator/dist/handler.zip")"

# ── 3. Deploy code to all three functions ────────────────────────────────────
echo "[2/3] Deploying Lambda code..."
for FN in confianca-orchestrator confianca-orchestrator-results confianca-orchestrator-timeout; do
  echo "      Updating ${FN}..."
  aws lambda update-function-code \
    --function-name "${FN}" \
    --zip-file "${ZIPFILE}" \
    --region "${REGION}" > /dev/null
  aws lambda wait function-updated \
    --function-name "${FN}" \
    --region "${REGION}"
done

# ── 4. Merge new env vars into confianca-orchestrator-results ─────────────────
echo "[3/3] Updating env vars and timeout on ${RESULTS_FN}..."

# Fetch current env vars as JSON object
EXISTING_VARS=$(aws lambda get-function-configuration \
  --function-name "${RESULTS_FN}" \
  --region "${REGION}" \
  --query 'Environment.Variables' \
  --output json)

# Merge new vars into existing ones (new values win on conflict)
MERGED_VARS=$(echo "${EXISTING_VARS}" | python3 -c "
import json, sys
existing = json.load(sys.stdin) or {}
new = {
    'GCP_SA_KEY_JSON': '''${GCP_SA_KEY_JSON}''',
    'GCP_PROJECT_ID':  '${GCP_PROJECT_ID}',
    'GCS_BUCKET':      '${GCS_BUCKET}',
}
existing.update(new)
print(json.dumps({'Variables': existing}))
")

aws lambda update-function-configuration \
  --function-name "${RESULTS_FN}" \
  --environment "${MERGED_VARS}" \
  --timeout 900 \
  --region "${REGION}" > /dev/null

aws lambda wait function-updated \
  --function-name "${RESULTS_FN}" \
  --region "${REGION}"

echo ""
echo "=== Deploy complete ==="
echo "  ${RESULTS_FN}: timeout=900s, GCP env vars set"
