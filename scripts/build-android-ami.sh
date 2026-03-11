#!/usr/bin/env bash
# scripts/build-android-ami.sh
#
# Launches a builder EC2, runs setup-android.sh, creates an AMI, then terminates.
# When done, prints the AMI ID and optionally updates the launch template.
#
# Usage:
#   S3_BUCKET=confianca-test-artifacts ./scripts/build-android-ami.sh
#
# Optional env overrides:
#   UPDATE_LAUNCH_TEMPLATE=true  -- auto-update launch template default AMI when done
#   INSTANCE_TYPE=c5.xlarge      -- builder instance type (default: c5.xlarge)
set -euo pipefail

S3_BUCKET=${S3_BUCKET:?Set S3_BUCKET env var}
REGION=${AWS_REGION:-us-east-1}
INSTANCE_TYPE=${INSTANCE_TYPE:-c5.xlarge}
UPDATE_LAUNCH_TEMPLATE=${UPDATE_LAUNCH_TEMPLATE:-false}

# Reuse existing infrastructure
BASE_AMI=ami-04680790a315cd58d
IAM_PROFILE=confianca-cloud-agent-profile
SECURITY_GROUP=sg-0ebd84d75e6252317
SUBNET_ID=subnet-072678c79ab54d9bd
LAUNCH_TEMPLATE_ID=lt-0726ac4d14ebf6062

SIGNAL_KEY="bootstrap/android-ami-build-signal.txt"
BUILD_ID="android-ami-build-$(date +%s)"

echo "=== Android AMI Builder ==="
echo "Build ID : ${BUILD_ID}"
echo "Instance : ${INSTANCE_TYPE}"
echo "Base AMI : ${BASE_AMI}"
echo ""

# ---------------------------------------------------------------------------
# Step 1: Upload setup-android.sh to S3 (ensure latest version)
# ---------------------------------------------------------------------------

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
aws s3 cp "${SCRIPT_DIR}/../agent-runner/setup-android.sh" \
  "s3://${S3_BUCKET}/bootstrap/setup-android.sh" --region "$REGION"
echo "✅ setup-android.sh uploaded to S3"

# Clear any previous signal
aws s3 rm "s3://${S3_BUCKET}/${SIGNAL_KEY}" --region "$REGION" 2>/dev/null || true

# ---------------------------------------------------------------------------
# Step 2: Launch builder EC2
# ---------------------------------------------------------------------------

# Write userdata to a temp file -- AWS CLI accepts plaintext and encodes it
USERDATA_FILE=$(mktemp /tmp/android-ami-userdata-XXXXXX.sh)
trap 'rm -f "$USERDATA_FILE"' EXIT

cat > "$USERDATA_FILE" <<USERDATA_EOF
#!/usr/bin/env bash
exec > /var/log/android-ami-build.log 2>&1
set -euo pipefail

echo "=== Starting Android AMI build \$(date) ==="

# Stop unattended-upgrades and wait for apt lock
systemctl stop unattended-upgrades 2>/dev/null || true
systemctl kill --kill-who=all apt-daily.service apt-daily-upgrade.service 2>/dev/null || true
while ! flock -n /var/lib/dpkg/lock-frontend -c true 2>/dev/null; do
  echo "Waiting for apt lock..."
  sleep 5
done

# Install curl + unzip (both in Ubuntu main repo -- no universe needed)
apt-get -o DPkg::Lock::Timeout=120 update -qq
apt-get -o DPkg::Lock::Timeout=120 install -y curl unzip

# Install AWS CLI v2 binary (official, no apt repo dependency)
echo "Installing AWS CLI v2..."
curl -fsSL "https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip" -o /tmp/awscliv2.zip
unzip -q /tmp/awscliv2.zip -d /tmp/awscli-pkg
/tmp/awscli-pkg/aws/install
rm -rf /tmp/awscliv2.zip /tmp/awscli-pkg
echo "AWS CLI version: \$(aws --version)"

# Wait for IAM credentials
echo "Waiting for IAM credentials..."
for i in \$(seq 1 30); do
  if /usr/local/bin/aws sts get-caller-identity --region ${REGION} >/dev/null 2>&1; then
    echo "IAM credentials ready (attempt \${i})"
    break
  fi
  sleep 10
done

# Download and run setup-android.sh
/usr/local/bin/aws s3 cp s3://${S3_BUCKET}/bootstrap/setup-android.sh /tmp/setup-android.sh --region ${REGION}
chmod +x /tmp/setup-android.sh
/tmp/setup-android.sh

echo "=== Build complete \$(date) ==="

# Signal success
echo "done" | /usr/local/bin/aws s3 cp - s3://${S3_BUCKET}/${SIGNAL_KEY} --region ${REGION}
USERDATA_EOF

echo "Launching builder instance..."

INSTANCE_ID=$(aws ec2 run-instances \
  --image-id "$BASE_AMI" \
  --instance-type "$INSTANCE_TYPE" \
  --subnet-id "$SUBNET_ID" \
  --security-group-ids "$SECURITY_GROUP" \
  --iam-instance-profile Name="$IAM_PROFILE" \
  --block-device-mappings '[{"DeviceName":"/dev/sda1","Ebs":{"VolumeSize":60,"VolumeType":"gp3","DeleteOnTermination":true}}]' \
  --tag-specifications "ResourceType=instance,Tags=[{Key=Name,Value=${BUILD_ID}},{Key=Project,Value=confianca},{Key=Role,Value=android-ami-builder}]" \
  --user-data "file://${USERDATA_FILE}" \
  --region "$REGION" \
  --query "Instances[0].InstanceId" \
  --output text)

echo "✅ Builder instance launched: ${INSTANCE_ID}"
echo "   Monitor logs: aws ssm start-session --target ${INSTANCE_ID}  (or check /var/log/android-ami-build.log)"

# ---------------------------------------------------------------------------
# Step 3: Poll S3 for completion signal (max 40 min)
# ---------------------------------------------------------------------------

echo ""
echo "⏳ Waiting for setup-android.sh to complete (up to 60 min)..."

MAX_WAIT=3600  # 60 minutes
POLL_INTERVAL=30
elapsed=0

while [ "$elapsed" -lt "$MAX_WAIT" ]; do
  sleep "$POLL_INTERVAL"
  elapsed=$((elapsed + POLL_INTERVAL))

  SIGNAL=$(aws s3 cp "s3://${S3_BUCKET}/${SIGNAL_KEY}" - --region "$REGION" 2>/dev/null || echo "")

  if [ "$SIGNAL" = "done" ]; then
    echo "✅ Build complete (${elapsed}s)"
    break
  fi

  echo "   Still running... (${elapsed}s elapsed)"
done

if [ "$SIGNAL" != "done" ]; then
  echo "❌ Timed out after ${MAX_WAIT}s. Check /var/log/android-ami-build.log on ${INSTANCE_ID}"
  echo "   SSM: aws ssm start-session --target ${INSTANCE_ID} --region ${REGION}"
  echo "   To terminate: aws ec2 terminate-instances --instance-ids ${INSTANCE_ID} --region ${REGION}"
  exit 1
fi

# ---------------------------------------------------------------------------
# Step 4: Stop instance
# ---------------------------------------------------------------------------

echo "Stopping instance ${INSTANCE_ID}..."
aws ec2 stop-instances --instance-ids "$INSTANCE_ID" --region "$REGION" > /dev/null

aws ec2 wait instance-stopped --instance-ids "$INSTANCE_ID" --region "$REGION"
echo "✅ Instance stopped"

# ---------------------------------------------------------------------------
# Step 5: Create AMI
# ---------------------------------------------------------------------------

AMI_NAME="confianca-cloud-agent-android-$(date +%Y%m%d-%H%M)"

echo "Creating AMI: ${AMI_NAME}..."

AMI_ID=$(aws ec2 create-image \
  --instance-id "$INSTANCE_ID" \
  --name "$AMI_NAME" \
  --description "Cloud Agent with Android SDK (API 34), AVD (Pixel 4), Flutter FVM" \
  --tag-specifications "ResourceType=image,Tags=[{Key=Project,Value=confianca},{Key=Role,Value=cloud-agent-android}]" \
  --region "$REGION" \
  --query "ImageId" \
  --output text)

echo "⏳ Waiting for AMI ${AMI_ID} to be available..."
aws ec2 wait image-available --image-ids "$AMI_ID" --region "$REGION"
echo "✅ AMI ready: ${AMI_ID}"

# ---------------------------------------------------------------------------
# Step 6: Terminate builder instance
# ---------------------------------------------------------------------------

aws ec2 terminate-instances --instance-ids "$INSTANCE_ID" --region "$REGION" > /dev/null
echo "✅ Builder instance terminated"

# ---------------------------------------------------------------------------
# Step 7: Optionally update launch template
# ---------------------------------------------------------------------------

if [ "$UPDATE_LAUNCH_TEMPLATE" = "true" ]; then
  echo "Updating launch template ${LAUNCH_TEMPLATE_ID} to use ${AMI_ID}..."
  aws ec2 create-launch-template-version \
    --launch-template-id "$LAUNCH_TEMPLATE_ID" \
    --source-version '$Default' \
    --launch-template-data "{\"ImageId\":\"${AMI_ID}\"}" \
    --region "$REGION" > /dev/null

  NEW_VERSION=$(aws ec2 describe-launch-template-versions \
    --launch-template-id "$LAUNCH_TEMPLATE_ID" \
    --query "sort_by(LaunchTemplateVersions, &VersionNumber)[-1].VersionNumber" \
    --region "$REGION" \
    --output text)

  aws ec2 modify-launch-template \
    --launch-template-id "$LAUNCH_TEMPLATE_ID" \
    --default-version "$NEW_VERSION" \
    --region "$REGION" > /dev/null

  echo "✅ Launch template updated to version ${NEW_VERSION} (AMI: ${AMI_ID})"
fi

# ---------------------------------------------------------------------------
# Done
# ---------------------------------------------------------------------------

echo ""
echo "=== AMI Build Complete ==="
echo "AMI ID  : ${AMI_ID}"
echo "AMI Name: ${AMI_NAME}"
echo ""

if [ "$UPDATE_LAUNCH_TEMPLATE" != "true" ]; then
  echo "To update the launch template now:"
  echo "  UPDATE_LAUNCH_TEMPLATE=true S3_BUCKET=${S3_BUCKET} AMI_ID=${AMI_ID} \\"
  echo "    aws ec2 create-launch-template-version --launch-template-id ${LAUNCH_TEMPLATE_ID} \\"
  echo "    --source-version '\$Default' --launch-template-data '{\"ImageId\":\"${AMI_ID}\"}' --region ${REGION}"
  echo ""
  echo "Or just trigger a one-off run with this AMI:"
  echo "  curl -X POST https://zsdw5rbfc5.execute-api.us-east-1.amazonaws.com/agents/run \\"
  echo "    -H 'Authorization: Bearer \$AGENT_API_TOKEN' \\"
  echo "    -d '{\"branch\":\"develop\",\"ami_id\":\"${AMI_ID}\"}'"
fi
