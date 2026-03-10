#!/usr/bin/env bash
# Sets up Android SDK + AVD + Flutter (FVM) on Ubuntu EC2.
# Idempotent -- safe to run multiple times.
set -euo pipefail

ANDROID_SDK_ROOT=${ANDROID_SDK_ROOT:-/opt/android-sdk}
JAVA_VERSION=17
API_LEVEL=34
AVD_NAME=cloud_agent_pixel4
FLUTTER_VERSION=${FLUTTER_VERSION:-3.35.3}

# Java
if ! java -version 2>&1 | grep -q "17"; then
  apt-get update -qq
  apt-get install -y openjdk-${JAVA_VERSION}-jdk-headless qemu-kvm libvirt-daemon-system
fi
export JAVA_HOME=/usr/lib/jvm/java-${JAVA_VERSION}-openjdk-amd64

# Android cmdline-tools
if [ ! -d "${ANDROID_SDK_ROOT}/cmdline-tools/latest" ]; then
  mkdir -p "${ANDROID_SDK_ROOT}/cmdline-tools"
  TOOLS_URL="https://dl.google.com/android/repository/commandlinetools-linux-11076708_latest.zip"
  curl -fsSL "$TOOLS_URL" -o /tmp/cmdline-tools.zip
  unzip -q /tmp/cmdline-tools.zip -d /tmp/cmdline-tools-extract
  mv /tmp/cmdline-tools-extract/cmdline-tools "${ANDROID_SDK_ROOT}/cmdline-tools/latest"
  rm -rf /tmp/cmdline-tools.zip /tmp/cmdline-tools-extract
fi

export PATH="${ANDROID_SDK_ROOT}/cmdline-tools/latest/bin:${ANDROID_SDK_ROOT}/platform-tools:${ANDROID_SDK_ROOT}/emulator:$PATH"

# Accept licenses + install packages
yes | sdkmanager --sdk_root="${ANDROID_SDK_ROOT}" --licenses >/dev/null 2>&1 || true
sdkmanager --sdk_root="${ANDROID_SDK_ROOT}" \
  "platform-tools" \
  "platforms;android-${API_LEVEL}" \
  "system-images;android-${API_LEVEL};google_apis;x86_64" \
  "emulator"

# Create AVD
if ! avdmanager list avd 2>/dev/null | grep -q "${AVD_NAME}"; then
  echo "no" | avdmanager create avd \
    --name "${AVD_NAME}" \
    --package "system-images;android-${API_LEVEL};google_apis;x86_64" \
    --device "pixel_4" \
    --force
fi

usermod -aG kvm ubuntu 2>/dev/null || true

# Flutter via FVM
if ! command -v fvm >/dev/null 2>&1; then
  curl -fsSL https://fvm.app/install.sh | bash
  export PATH="$HOME/.pub-cache/bin:$PATH"
fi

if ! fvm list 2>/dev/null | grep -q "${FLUTTER_VERSION}"; then
  fvm install "${FLUTTER_VERSION}" --skip-pub-get
fi
fvm global "${FLUTTER_VERSION}"

# Persist environment for all subsequent sessions
cat > /etc/profile.d/android-flutter.sh <<ENVEOF
export ANDROID_SDK_ROOT="${ANDROID_SDK_ROOT}"
export ANDROID_AVD_HOME="/root/.android/avd"
export JAVA_HOME="/usr/lib/jvm/java-${JAVA_VERSION}-openjdk-amd64"
export PATH="\${ANDROID_SDK_ROOT}/cmdline-tools/latest/bin:\${ANDROID_SDK_ROOT}/platform-tools:\${ANDROID_SDK_ROOT}/emulator:\${PATH}"
export PATH="\$HOME/.pub-cache/bin:\${PATH}"
ENVEOF

echo "Android + Flutter setup complete."
