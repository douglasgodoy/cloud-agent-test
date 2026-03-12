#!/usr/bin/env bash
# Sets up Android SDK + AVD + Flutter (FVM) on Ubuntu EC2.
# Idempotent -- safe to run multiple times.
# S3_BUCKET and AWS_REGION must be set in environment for progress logging.
set -uo pipefail   # no -e: we log errors and continue

ANDROID_SDK_ROOT=${ANDROID_SDK_ROOT:-/opt/android-sdk}
JAVA_VERSION=17
API_LEVEL=34
AVD_NAME=cloud_agent_pixel4
FLUTTER_VERSION=${FLUTTER_VERSION:-3.27.0}
S3_BUCKET=${S3_BUCKET:-}
AWS_REGION=${AWS_REGION:-us-east-1}
LOG_KEY="bootstrap/setup-android-progress.log"

# ---------------------------------------------------------------------------
# Helper: write a timestamped progress line to S3 (best-effort)
# ---------------------------------------------------------------------------
log_progress() {
  local msg="[$(date -u '+%H:%M:%S UTC')] $1"
  echo "$msg"
  if [ -n "$S3_BUCKET" ] && command -v aws >/dev/null 2>&1; then
    # Append by downloading, appending, re-uploading
    local tmp=$(mktemp)
    aws s3 cp "s3://${S3_BUCKET}/${LOG_KEY}" "$tmp" --region "$AWS_REGION" 2>/dev/null || true
    echo "$msg" >> "$tmp"
    aws s3 cp "$tmp" "s3://${S3_BUCKET}/${LOG_KEY}" --region "$AWS_REGION" 2>/dev/null || true
    rm -f "$tmp"
  fi
}

log_progress "=== setup-android.sh started ==="

# ---------------------------------------------------------------------------
# Java + KVM
# ---------------------------------------------------------------------------
log_progress "STEP 1: Checking Java ${JAVA_VERSION}..."
if ! java -version 2>&1 | grep -q "17"; then
  log_progress "STEP 1a: apt-get update..."
  apt-get update -qq
  log_progress "STEP 1b: Installing openjdk-${JAVA_VERSION} (no kvm/libvirt -- not needed for emulator on Nitro)..."
  DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    openjdk-${JAVA_VERSION}-jdk-headless cpu-checker
  log_progress "STEP 1c: Java installed."
else
  log_progress "STEP 1: Java already installed, skipping."
fi
export JAVA_HOME=/usr/lib/jvm/java-${JAVA_VERSION}-openjdk-amd64

# ---------------------------------------------------------------------------
# Android cmdline-tools
# ---------------------------------------------------------------------------
log_progress "STEP 2: Checking Android cmdline-tools..."
if [ ! -d "${ANDROID_SDK_ROOT}/cmdline-tools/latest" ]; then
  mkdir -p "${ANDROID_SDK_ROOT}/cmdline-tools"
  TOOLS_URL="https://dl.google.com/android/repository/commandlinetools-linux-11076708_latest.zip"
  log_progress "STEP 2a: Downloading cmdline-tools..."
  curl -fsSL --connect-timeout 30 --max-time 300 "$TOOLS_URL" -o /tmp/cmdline-tools.zip
  log_progress "STEP 2b: Unzipping cmdline-tools..."
  unzip -q /tmp/cmdline-tools.zip -d /tmp/cmdline-tools-extract
  mv /tmp/cmdline-tools-extract/cmdline-tools "${ANDROID_SDK_ROOT}/cmdline-tools/latest"
  rm -rf /tmp/cmdline-tools.zip /tmp/cmdline-tools-extract
  log_progress "STEP 2c: cmdline-tools installed."
else
  log_progress "STEP 2: cmdline-tools already present, skipping."
fi

export PATH="${ANDROID_SDK_ROOT}/cmdline-tools/latest/bin:${ANDROID_SDK_ROOT}/platform-tools:${ANDROID_SDK_ROOT}/emulator:$PATH"

# ---------------------------------------------------------------------------
# SDK licenses
# ---------------------------------------------------------------------------
log_progress "STEP 3: Accepting SDK licenses..."
yes | sdkmanager --sdk_root="${ANDROID_SDK_ROOT}" --licenses >/dev/null 2>&1 || true
log_progress "STEP 3: Licenses accepted."

# ---------------------------------------------------------------------------
# SDK packages (one at a time so we can log each)
# ---------------------------------------------------------------------------
log_progress "STEP 4: Installing platform-tools..."
sdkmanager --sdk_root="${ANDROID_SDK_ROOT}" "platform-tools"
log_progress "STEP 4: platform-tools done."

log_progress "STEP 5: Installing platforms;android-${API_LEVEL}..."
sdkmanager --sdk_root="${ANDROID_SDK_ROOT}" "platforms;android-${API_LEVEL}"
log_progress "STEP 5: platforms;android-${API_LEVEL} done."

log_progress "STEP 6: Installing emulator..."
sdkmanager --sdk_root="${ANDROID_SDK_ROOT}" "emulator"
log_progress "STEP 6: emulator done."

log_progress "STEP 7: Installing system-images;android-${API_LEVEL};google_apis;x86_64 (~1.5GB, may take 30+ min)..."
sdkmanager --sdk_root="${ANDROID_SDK_ROOT}" \
  "system-images;android-${API_LEVEL};google_apis;x86_64"
log_progress "STEP 7: system-images done."

# ---------------------------------------------------------------------------
# Create AVD
# ---------------------------------------------------------------------------
log_progress "STEP 8: Creating AVD ${AVD_NAME}..."
if ! avdmanager list avd 2>/dev/null | grep -q "${AVD_NAME}"; then
  echo "no" | avdmanager create avd \
    --name "${AVD_NAME}" \
    --package "system-images;android-${API_LEVEL};google_apis;x86_64" \
    --device "pixel_4" \
    --force
  log_progress "STEP 8: AVD created."
else
  log_progress "STEP 8: AVD already exists, skipping."
fi

usermod -aG kvm ubuntu 2>/dev/null || true

# ---------------------------------------------------------------------------
# Flutter via FVM
# ---------------------------------------------------------------------------
log_progress "STEP 9: Checking FVM..."
if ! command -v fvm >/dev/null 2>&1; then
  log_progress "STEP 9a: Installing FVM..."
  curl -fsSL --connect-timeout 30 --max-time 120 https://fvm.app/install.sh | bash
  export PATH="$HOME/.pub-cache/bin:$PATH"
  log_progress "STEP 9b: FVM installed."
else
  export PATH="$HOME/.pub-cache/bin:$PATH"
  log_progress "STEP 9: FVM already installed."
fi

log_progress "STEP 10: Installing Flutter ${FLUTTER_VERSION} via FVM..."
if ! fvm list 2>/dev/null | grep -q "${FLUTTER_VERSION}"; then
  fvm install "${FLUTTER_VERSION}" --skip-pub-get
  log_progress "STEP 10: Flutter ${FLUTTER_VERSION} installed."
else
  log_progress "STEP 10: Flutter ${FLUTTER_VERSION} already installed."
fi
fvm global "${FLUTTER_VERSION}"
log_progress "STEP 10: fvm global set."

# ---------------------------------------------------------------------------
# Persist environment
# ---------------------------------------------------------------------------
cat > /etc/profile.d/android-flutter.sh <<ENVEOF
export ANDROID_SDK_ROOT="${ANDROID_SDK_ROOT}"
export ANDROID_AVD_HOME="/root/.android/avd"
export JAVA_HOME="/usr/lib/jvm/java-${JAVA_VERSION}-openjdk-amd64"
export PATH="\${ANDROID_SDK_ROOT}/cmdline-tools/latest/bin:\${ANDROID_SDK_ROOT}/platform-tools:\${ANDROID_SDK_ROOT}/emulator:\${PATH}"
export PATH="\$HOME/.pub-cache/bin:\${PATH}"
ENVEOF

log_progress "=== setup-android.sh COMPLETE ==="
echo "Android + Flutter setup complete."
