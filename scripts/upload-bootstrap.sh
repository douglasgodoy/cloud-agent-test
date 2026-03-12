#!/usr/bin/env bash
# scripts/upload-bootstrap.sh
# Uploads agent-runner bootstrap files to S3 for EC2 to download.
set -euo pipefail

S3_BUCKET=${S3_BUCKET:?Set S3_BUCKET env var}
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AGENT_DIR="${SCRIPT_DIR}/../agent-runner"

echo "Uploading bootstrap files to s3://${S3_BUCKET}/bootstrap/..."

aws s3 cp "${AGENT_DIR}/agent-runner.sh"       "s3://${S3_BUCKET}/bootstrap/agent-runner.sh"
aws s3 cp "${AGENT_DIR}/ai-analyzer.js"        "s3://${S3_BUCKET}/bootstrap/ai-analyzer.js"
aws s3 cp "${AGENT_DIR}/setup-android.sh"      "s3://${S3_BUCKET}/bootstrap/setup-android.sh"
aws s3 cp "${AGENT_DIR}/bootstrap-android.sh"  "s3://${S3_BUCKET}/bootstrap/bootstrap-android.sh"
aws s3 sync "${AGENT_DIR}/prompts/"            "s3://${S3_BUCKET}/bootstrap/prompts/"

echo "Done."
