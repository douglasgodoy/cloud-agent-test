#!/bin/bash
set -euo pipefail

# Setup Firebase Test Lab prerequisites for the confi-admin GCP project.
# This script is idempotent — safe to run multiple times.

PROJECT_ID="confi-admin"
SA_NAME="confianca-ftl-runner"
SA_EMAIL="${SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"
BUCKET_NAME="confianca-ftl-artifacts"
BUCKET_REGION="us-central1"
KEY_FILE="/tmp/${SA_NAME}-key.json"

echo "[1/4] Enabling required APIs..."
gcloud services enable testing.googleapis.com --project="${PROJECT_ID}"
gcloud services enable toolresults.googleapis.com --project="${PROJECT_ID}"

echo "[2/4] Creating service account ${SA_NAME}..."
gcloud iam service-accounts create "${SA_NAME}" \
  --display-name="Confianca Firebase Test Lab Runner" \
  --project="${PROJECT_ID}" 2>/dev/null || true

echo "      Binding IAM roles..."
for ROLE in roles/firebase.qaAdmin roles/storage.objectAdmin roles/cloudtestservice.testAdmin; do
  gcloud projects add-iam-policy-binding "${PROJECT_ID}" \
    --member="serviceAccount:${SA_EMAIL}" \
    --role="${ROLE}" \
    --condition=None 2>/dev/null || true
done

echo "[3/4] Creating GCS bucket gs://${BUCKET_NAME}..."
gcloud storage buckets create "gs://${BUCKET_NAME}" \
  --project="${PROJECT_ID}" \
  --location="${BUCKET_REGION}" \
  --uniform-bucket-level-access 2>/dev/null || true

echo "[4/4] Generating service account key..."
gcloud iam service-accounts keys create "${KEY_FILE}" \
  --iam-account="${SA_EMAIL}" \
  --project="${PROJECT_ID}"

echo ""
echo "=== GCP_SA_KEY_JSON (base64-encoded, paste into Lambda env var) ==="
base64 -w 0 "${KEY_FILE}"
echo ""
echo ""
echo "=== Setup complete ==="
echo "  Service account : ${SA_EMAIL}"
echo "  GCS bucket      : gs://${BUCKET_NAME}"
echo "  Key file        : ${KEY_FILE}  (delete after copying the value above)"
