#!/usr/bin/env bash
# bootstrap-android.sh
# Runs on EC2 at launch (via cloud-config runcmd).
# Downloads and runs setup-android.sh, then writes the S3 signal.
# Required env vars: S3_BUCKET, AWS_REGION, SIGNAL_KEY

exec >> /var/log/android-ami-build.log 2>&1
set -uo pipefail

LOG_KEY="bootstrap/android-ami-build-bootstrap.log"

s3log() {
  local msg="[$(date -u '+%H:%M:%S UTC')] $1"
  echo "$msg"
  if command -v aws >/dev/null 2>&1; then
    local tmp
    tmp=$(mktemp)
    aws s3 cp "s3://${S3_BUCKET}/${LOG_KEY}" "$tmp" --region "$AWS_REGION" 2>/dev/null || true
    echo "$msg" >> "$tmp"
    aws s3 cp "$tmp" "s3://${S3_BUCKET}/${LOG_KEY}" --region "$AWS_REGION" 2>/dev/null || true
    rm -f "$tmp"
  fi
}

echo "=== bootstrap-android.sh started $(date) ==="
echo "S3_BUCKET=${S3_BUCKET} AWS_REGION=${AWS_REGION}"

# ---------------------------------------------------------------------------
# Step 1: Wait for apt lock
# ---------------------------------------------------------------------------
echo "Waiting for apt lock..."
for i in $(seq 1 60); do
  if flock -n /var/lib/dpkg/lock-frontend -c true 2>/dev/null; then
    echo "apt lock free after ${i} attempts"
    break
  fi
  sleep 5
done

# ---------------------------------------------------------------------------
# Step 2: Install curl + unzip
# ---------------------------------------------------------------------------
echo "Running apt-get update..."
apt-get -o DPkg::Lock::Timeout=180 update -qq 2>&1 | tail -5
echo "Installing curl + unzip..."
DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=180 install -y curl unzip 2>&1 | tail -5
echo "curl+unzip installed."

# ---------------------------------------------------------------------------
# Step 3: Install AWS CLI v2
# ---------------------------------------------------------------------------
echo "Downloading AWS CLI v2..."
for i in 1 2 3; do
  curl -fsSL --connect-timeout 30 --max-time 300 \
    "https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip" \
    -o /tmp/awscliv2.zip && break
  echo "curl attempt $i failed, retrying in 15s..."
  sleep 15
done
echo "Installing AWS CLI v2..."
unzip -q /tmp/awscliv2.zip -d /tmp/awscli-pkg
/tmp/awscli-pkg/aws/install
rm -rf /tmp/awscliv2.zip /tmp/awscli-pkg
echo "AWS CLI: $(/usr/local/bin/aws --version 2>&1)"

# Now we have AWS CLI — start S3 logging
s3log "BOOTSTRAP: AWS CLI installed, S3 logging active"

# ---------------------------------------------------------------------------
# Step 4: Wait for IAM credentials
# ---------------------------------------------------------------------------
s3log "BOOTSTRAP: waiting for IAM credentials..."
for i in $(seq 1 30); do
  if /usr/local/bin/aws sts get-caller-identity --region "$AWS_REGION" >/dev/null 2>&1; then
    s3log "BOOTSTRAP: IAM credentials ready (attempt ${i})"
    break
  fi
  sleep 10
done

# ---------------------------------------------------------------------------
# Step 5: Download and run setup-android.sh
# ---------------------------------------------------------------------------
s3log "BOOTSTRAP: downloading setup-android.sh..."
/usr/local/bin/aws s3 cp "s3://${S3_BUCKET}/bootstrap/setup-android.sh" /tmp/setup-android.sh --region "$AWS_REGION"
chmod +x /tmp/setup-android.sh
s3log "BOOTSTRAP: running setup-android.sh..."
S3_BUCKET="$S3_BUCKET" AWS_REGION="$AWS_REGION" /tmp/setup-android.sh

# ---------------------------------------------------------------------------
# Step 6: Signal done
# ---------------------------------------------------------------------------
s3log "BOOTSTRAP: setup-android.sh complete. Writing signal..."
echo "done" | /usr/local/bin/aws s3 cp - "s3://${S3_BUCKET}/${SIGNAL_KEY}" --region "$AWS_REGION"
s3log "BOOTSTRAP: all done."
