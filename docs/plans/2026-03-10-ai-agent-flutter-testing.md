# AI-Powered Flutter Test Agent Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Transform cloud-agent-test from a dumb EC2 test runner into an AI agent that analyzes git changes, selects relevant Flutter integration test suites, generates new Dart integration tests, runs them on an Android emulator on EC2, and produces an intelligent validation report — all with Telegram notifications at every step.

**Architecture:** AI phases are injected into the existing `agent-runner.sh` flow (minimal architecture change). A zero-dependency Node.js script (`ai-analyzer.js`) handles all LLM communication via native `fetch()`. EC2 runs an Android emulator (Pixel 4, API 34) for genuine mobile execution. Every AI step degrades gracefully — if the LLM fails, the agent falls back to the original behavior.

**Tech Stack:** Bash (agent-runner.sh), Node.js ESM native fetch (ai-analyzer.js), TypeScript (orchestrator/handler.ts), Android SDK + AVD (emulator), Flutter via FVM, Claude/Gemini/OpenAI REST APIs, AWS EC2/S3/SQS/DynamoDB/Lambda, Telegram Bot API

**MVP Scope:** confianca-app only (Flutter mobile). No API testing, no Playwright.

---

## Context: Existing Flow (Before)

```
EC2 boots -> clone -> read_config -> start_recording -> run_setup -> run_tests -> finalize
```

## Target Flow (After)

```
EC2 boots (Android SDK + Flutter + AVD pre-installed)
-> clone
-> read_config
-> collect_context        NEW: git diff + commits + .claude/ artifacts -> context.json
-> ai_select_suites       NEW: LLM picks relevant suites -> selected-suites.json
-> ai_generate_tests      NEW: LLM generates Dart test -> integration_test/ai_generated/
-> wait_for_emulator      NEW: start AVD, wait for boot
-> start_recording        (Xvfb mirrors emulator display)
-> run_setup              (flutter pub get)
-> run_selected_suites    MODIFIED: run only AI-selected suites
-> run_generated_tests    NEW: run AI-generated Dart tests
-> ai_generate_report     NEW: LLM analyzes results -> report.md
-> finalize               (upload S3 -> SQS -> Telegram -> self-terminate)
```

## S3 Artifact Structure (After)

```
s3://confianca-test-artifacts/{runId}/
|-- video/test-recording.mp4
|-- screenshots/
|-- logs/
|   |-- agent-runner.log
|   |-- setup.log
|   |-- test.log
|   `-- emulator.log
|-- ai/                          NEW
|   |-- context.json
|   |-- selected-suites.json
|   |-- generated-tests/
|   |   `-- ai_generated_test.dart
|   |-- test-results.json
|   `-- report.md
|-- metadata.json
`-- results.json
```

---

## Task 1: Create `ai-analyzer.js` Scaffold with LLM Adapter

**Files:**
- Create: `agent-runner/ai-analyzer.js`

This is a zero-dependency Node.js ESM script invoked as:
```
node ai-analyzer.js <command> --output <path> [--context <path>] [--config <path>]
```

Commands: `collect-context | select-suites | generate-tests | analyze-report`

**Always exits 0** — failures are written to output as `{ "error": "..." }` for graceful degradation.

**Step 1: Create the file**

```javascript
#!/usr/bin/env node
// agent-runner/ai-analyzer.js
// Zero-dependency AI analyzer -- uses native fetch (Node 18+)
// Always exits 0: failures are written to output for graceful degradation.

import { readFileSync, writeFileSync, existsSync, mkdirSync } from "fs";
import { spawnSync } from "child_process";
import { resolve, dirname, join } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// CLI parsing
// ---------------------------------------------------------------------------

const args = process.argv.slice(2);
const command = args[0];

function getFlag(flag) {
  const idx = args.indexOf(flag);
  return idx !== -1 ? args[idx + 1] : null;
}

const OUTPUT_FILE = getFlag("--output");
const CONTEXT_FILE_ARG = getFlag("--context");
const CONFIG_FILE_ARG = getFlag("--config");
const RESULTS_FILE_ARG = getFlag("--results");
const REPO_DIR = getFlag("--repo-dir") || process.cwd();

// ---------------------------------------------------------------------------
// Safe shell helper -- uses spawnSync with array args (no shell injection)
// ---------------------------------------------------------------------------

function runCmd(cmd, cmdArgs = [], opts = {}) {
  const result = spawnSync(cmd, cmdArgs, {
    cwd: REPO_DIR,
    encoding: "utf8",
    ...opts,
  });
  if (result.error) return "";
  return (result.stdout || "").trim();
}

// ---------------------------------------------------------------------------
// LLM Provider Abstraction
// ---------------------------------------------------------------------------

const AI_PROVIDER = process.env.AI_PROVIDER || "claude";
const AI_MODEL = process.env.AI_MODEL || "claude-sonnet-4-6";
const AI_API_KEY = process.env.AI_API_KEY || "";

async function callLLM(systemPrompt, userMessage) {
  if (!AI_API_KEY) throw new Error("AI_API_KEY is not set");

  if (AI_PROVIDER === "claude") {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": AI_API_KEY,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: AI_MODEL,
        max_tokens: 8192,
        system: systemPrompt,
        messages: [{ role: "user", content: userMessage }],
      }),
    });
    if (!res.ok) throw new Error(`Claude API error: ${res.status} ${await res.text()}`);
    const data = await res.json();
    return data.content[0].text;
  }

  if (AI_PROVIDER === "gemini") {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${AI_MODEL}:generateContent?key=${AI_API_KEY}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          system_instruction: { parts: [{ text: systemPrompt }] },
          contents: [{ parts: [{ text: userMessage }] }],
        }),
      }
    );
    if (!res.ok) throw new Error(`Gemini API error: ${res.status} ${await res.text()}`);
    const data = await res.json();
    return data.candidates[0].content.parts[0].text;
  }

  if (AI_PROVIDER === "openai") {
    const res = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${AI_API_KEY}`,
      },
      body: JSON.stringify({
        model: AI_MODEL,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userMessage },
        ],
      }),
    });
    if (!res.ok) throw new Error(`OpenAI API error: ${res.status} ${await res.text()}`);
    const data = await res.json();
    return data.choices[0].message.content;
  }

  throw new Error(`Unknown AI_PROVIDER: ${AI_PROVIDER}`);
}

function readPrompt(name) {
  return readFileSync(join(__dirname, "prompts", `${name}.txt`), "utf8");
}

function writeOutput(data) {
  if (!OUTPUT_FILE) {
    console.log(typeof data === "string" ? data : JSON.stringify(data, null, 2));
    return;
  }
  mkdirSync(dirname(resolve(OUTPUT_FILE)), { recursive: true });
  writeFileSync(OUTPUT_FILE, typeof data === "string" ? data : JSON.stringify(data, null, 2));
}

// ---------------------------------------------------------------------------
// Commands (stubs -- filled in subsequent tasks)
// ---------------------------------------------------------------------------

async function cmdCollectContext() { writeOutput({ error: "not yet implemented" }); }
async function cmdSelectSuites() { writeOutput({ error: "not yet implemented" }); }
async function cmdGenerateTests() { writeOutput({ error: "not yet implemented" }); }
async function cmdAnalyzeReport() { writeOutput({ error: "not yet implemented" }); }

// ---------------------------------------------------------------------------
// Entry
// ---------------------------------------------------------------------------

const commands = {
  "collect-context": cmdCollectContext,
  "select-suites": cmdSelectSuites,
  "generate-tests": cmdGenerateTests,
  "analyze-report": cmdAnalyzeReport,
};

if (!command || !commands[command]) {
  console.error(`Unknown command: ${command}. Valid: ${Object.keys(commands).join(", ")}`);
  process.exit(0);
}

commands[command]().catch((err) => {
  console.error(`[ai-analyzer] ${command} failed:`, err.message);
  writeOutput({ error: err.message });
  process.exit(0); // Always exit 0
});
```

**Step 2: Verify Node version supports native fetch**

```bash
node --version  # Must be >= 18.0.0
node -e "console.log(typeof fetch)"  # Expected: function
```

**Step 3: Smoke test**

```bash
cd /home/douglas/personal/cloud-agent-test/agent-runner
node ai-analyzer.js collect-context --output /tmp/test-out.json
# Expected: exits 0, writes {"error": "not yet implemented"}
```

**Step 4: Commit**

```bash
git add agent-runner/ai-analyzer.js
git commit -m "feat: add ai-analyzer.js scaffold with LLM adapter (Claude/Gemini/OpenAI)"
```

---

## Task 2: Implement `collect-context` Command

**Files:**
- Modify: `agent-runner/ai-analyzer.js` — replace `cmdCollectContext` stub

**Step 1: Replace `cmdCollectContext` with this implementation**

Note: All shell commands use `runCmd(cmd, args)` with array arguments to prevent injection.

```javascript
async function cmdCollectContext() {
  const MAIN_BRANCH = process.env.MAIN_BRANCH || "main";

  // Git diff vs main branch (exclude lock files)
  const diff = runCmd("git", [
    "diff", `origin/${MAIN_BRANCH}...HEAD`,
    "--", ".", ":(exclude)*.lock", ":(exclude)pubspec.lock",
  ]);

  // Recent commit messages on this branch vs main
  const commits = runCmd("git", [
    "log", `origin/${MAIN_BRANCH}..HEAD`,
    "--oneline", "--no-merges",
  ]);

  // Changed files list
  const changedFilesRaw = runCmd("git", [
    "diff", "--name-only", `origin/${MAIN_BRANCH}...HEAD`,
  ]);

  // Claude Code project context (.claude/CLAUDE.md)
  const claudeMd = (() => {
    const p = join(REPO_DIR, ".claude", "CLAUDE.md");
    return existsSync(p) ? readFileSync(p, "utf8").slice(0, 3000) : null;
  })();

  const context = {
    collectedAt: new Date().toISOString(),
    mainBranch: MAIN_BRANCH,
    repoDir: REPO_DIR,
    git: {
      commits: commits || "(no commits)",
      changedFiles: changedFilesRaw ? changedFilesRaw.split("\n").filter(Boolean) : [],
      diff: diff ? diff.slice(0, 20000) : "(no diff -- branch is up to date with main)",
    },
    claudeCode: {
      projectContext: claudeMd,
    },
  };

  writeOutput(context);
  console.log(`[ai-analyzer] Context collected. Changed files: ${context.git.changedFiles.length}`);
}
```

**Step 2: Test locally against the confianca-app repo**

```bash
cd /home/douglas/personal/confianca/confianca-app
node /home/douglas/personal/cloud-agent-test/agent-runner/ai-analyzer.js \
  collect-context \
  --output /tmp/context.json \
  --repo-dir .
cat /tmp/context.json | head -30
# Expected: JSON with git.commits, git.changedFiles, git.diff
```

**Step 3: Commit**

```bash
cd /home/douglas/personal/cloud-agent-test
git add agent-runner/ai-analyzer.js
git commit -m "feat: implement collect-context command (git diff + commits + Claude artifacts)"
```

---

## Task 3: Implement `select-suites` Command + Prompt File

**Files:**
- Modify: `agent-runner/ai-analyzer.js` — replace `cmdSelectSuites` stub
- Create: `agent-runner/prompts/select-suites.txt`

**Step 1: Create the prompts directory**

```bash
mkdir -p /home/douglas/personal/cloud-agent-test/agent-runner/prompts
```

**Step 2: Create `agent-runner/prompts/select-suites.txt`**

```
You are an expert mobile app testing engineer. Your job is to analyze a git diff and select which integration test suites are most relevant to run.

You will receive:
1. A context.json with the git diff, commit messages, and changed files
2. A list of available test suites from .cloud-agent.yml

Rules:
- Select ONLY suites that test functionality touched by the changes
- Always include "login" suite if authentication files changed
- If changes are global (pubspec.yaml, main.dart, theme) or unclear -> return ALL suites
- If only a single feature changed -> return only that feature suite
- Return a JSON object with this exact structure:
  {
    "selectedSuites": ["suite1", "suite2"],
    "reasoning": "One sentence explaining why these suites were selected",
    "runAll": false
  }
- If running all suites: set "runAll": true and list all suite names
- Respond with ONLY valid JSON. No markdown, no explanation outside the JSON.
```

**Step 3: Replace `cmdSelectSuites` with this implementation**

```javascript
async function cmdSelectSuites() {
  if (!CONTEXT_FILE_ARG || !existsSync(CONTEXT_FILE_ARG)) {
    writeOutput({ selectedSuites: ["all"], reasoning: "No context -- running all suites", runAll: true });
    return;
  }
  if (!CONFIG_FILE_ARG || !existsSync(CONFIG_FILE_ARG)) {
    writeOutput({ selectedSuites: ["all"], reasoning: "No config -- running all suites", runAll: true });
    return;
  }

  const context = JSON.parse(readFileSync(CONTEXT_FILE_ARG, "utf8"));
  const configYaml = readFileSync(CONFIG_FILE_ARG, "utf8");

  // Parse suite names from YAML (regex -- no yaml parser dependency)
  const suitesMatch = configYaml.match(/^suites:\s*\n((?:\s+\w+:.*\n?)+)/m);
  const suiteNames = suitesMatch
    ? [...suitesMatch[1].matchAll(/^\s+(\w+):/gm)].map((m) => m[1])
    : [];

  if (suiteNames.length === 0) {
    writeOutput({ selectedSuites: [], reasoning: "No suites defined in config", runAll: true });
    return;
  }

  const systemPrompt = readPrompt("select-suites");
  const userMessage = `Available suites: ${suiteNames.join(", ")}

Context:
${JSON.stringify(context, null, 2).slice(0, 15000)}`;

  const response = await callLLM(systemPrompt, userMessage);

  // Extract JSON (handle markdown code blocks)
  const jsonMatch = response.match(/\{[\s\S]*\}/);
  if (!jsonMatch) throw new Error("LLM did not return valid JSON");

  const result = JSON.parse(jsonMatch[0]);
  writeOutput(result);
  console.log(`[ai-analyzer] Selected: ${result.selectedSuites.join(", ")} -- ${result.reasoning}`);
}
```

**Step 4: Test select-suites**

```bash
export AI_PROVIDER=claude
export AI_MODEL=claude-haiku-4-5-20251001  # cheap model for testing
export AI_API_KEY=your_key_here

node /home/douglas/personal/cloud-agent-test/agent-runner/ai-analyzer.js \
  select-suites \
  --context /tmp/context.json \
  --config /home/douglas/personal/confianca/confianca-app/.cloud-agent.yml \
  --output /tmp/selected-suites.json
cat /tmp/selected-suites.json
# Expected: {"selectedSuites": ["login"], "reasoning": "...", "runAll": false}
```

**Step 5: Commit**

```bash
git add agent-runner/ai-analyzer.js agent-runner/prompts/select-suites.txt
git commit -m "feat: implement select-suites command with LLM-driven suite selection"
```

---

## Task 4: Implement `generate-tests` Command + Prompt File

**Files:**
- Modify: `agent-runner/ai-analyzer.js` — replace `cmdGenerateTests` stub
- Create: `agent-runner/prompts/generate-tests.txt`

**IMPORTANT: Before writing the prompt, read the existing test patterns:**

```bash
ls /home/douglas/personal/confianca/confianca-app/integration_test/
ls /home/douglas/personal/confianca/confianca-app/integration_test/robots/
cat /home/douglas/personal/confianca/confianca-app/integration_test/flows/login_flow_test.dart
```

The `generate-tests.txt` prompt MUST include real examples from the codebase so the LLM generates Dart that matches the exact robots/helpers style used in this project.

**Step 1: Create `agent-runner/prompts/generate-tests.txt`**

(Template — fill the EXAMPLE section with actual robot/flow files after reading them above)

```
You are an expert Flutter mobile testing engineer specializing in integration tests.
Your job is to generate a new Flutter integration test that covers the changed functionality.

You will receive:
1. A context.json with the git diff and changed files
2. Example test files showing the existing robots/helpers pattern used in this project

Rules:
- Follow the EXACT same pattern as the example tests provided
- Use the same import paths, robot classes, and helper patterns
- The test file must be valid Dart that compiles without modification
- Use existing Robot classes -- do NOT create new ones
- Test method names must use snake_case and describe user actions
- Output ONLY valid Dart code. No markdown. No explanation. Just the .dart file content.
- The file will be saved as: integration_test/ai_generated/ai_generated_test.dart
```

**Step 2: Replace `cmdGenerateTests` stub**

```javascript
async function cmdGenerateTests() {
  if (!CONTEXT_FILE_ARG || !existsSync(CONTEXT_FILE_ARG)) {
    console.log("[ai-analyzer] No context file -- skipping test generation");
    writeOutput("// AI test generation skipped: no context available");
    return;
  }

  const context = JSON.parse(readFileSync(CONTEXT_FILE_ARG, "utf8"));

  // Read existing test examples (safe path join, no user input)
  function readDartExample(dir, maxFiles = 2) {
    if (!existsSync(dir)) return "";
    const result = spawnSync("find", [dir, "-name", "*.dart", "-type", "f"], { encoding: "utf8" });
    const files = (result.stdout || "").trim().split("\n").filter(Boolean).slice(0, maxFiles);
    return files.map((f) => {
      try { return `// FILE: ${f}\n${readFileSync(f, "utf8").slice(0, 3000)}`; } catch { return null; }
    }).filter(Boolean).join("\n\n---\n\n");
  }

  const examples = [
    readDartExample(join(REPO_DIR, "integration_test", "robots"), 2),
    readDartExample(join(REPO_DIR, "integration_test", "flows"), 1),
    readDartExample(join(REPO_DIR, "integration_test", "helpers"), 1),
  ].filter(Boolean).join("\n\n===\n\n");

  const systemPrompt = readPrompt("generate-tests");
  const userMessage = `Existing test pattern examples:\n${examples}\n\nContext (what changed):\n${JSON.stringify({ git: context.git }, null, 2).slice(0, 12000)}`;

  const dartCode = await callLLM(systemPrompt, userMessage);

  // Strip markdown fences if LLM wrapped in them
  const cleaned = dartCode
    .replace(/^```dart\s*/m, "")
    .replace(/^```\s*/m, "")
    .replace(/```$/m, "")
    .trim();

  writeOutput(cleaned);
  console.log(`[ai-analyzer] Generated test file (${cleaned.length} chars)`);
}
```

**Step 3: Test generate-tests**

```bash
export AI_MODEL=claude-sonnet-4-6  # use sonnet for code generation quality

node /home/douglas/personal/cloud-agent-test/agent-runner/ai-analyzer.js \
  generate-tests \
  --context /tmp/context.json \
  --repo-dir /home/douglas/personal/confianca/confianca-app \
  --output /tmp/ai_generated_test.dart
cat /tmp/ai_generated_test.dart
# Expected: valid Dart matching robots/helpers pattern, no markdown fences
```

**Step 4: Manually verify the generated Dart compiles**

```bash
cd /home/douglas/personal/confianca/confianca-app
mkdir -p integration_test/ai_generated
cp /tmp/ai_generated_test.dart integration_test/ai_generated/
fvm flutter analyze integration_test/ai_generated/ai_generated_test.dart
# Expected: no errors
```

**Step 5: Commit**

```bash
cd /home/douglas/personal/cloud-agent-test
git add agent-runner/ai-analyzer.js agent-runner/prompts/generate-tests.txt
git commit -m "feat: implement generate-tests command -- AI generates Dart integration tests"
```

---

## Task 5: Implement `analyze-report` Command + Prompt File

**Files:**
- Modify: `agent-runner/ai-analyzer.js` — replace `cmdAnalyzeReport` stub
- Create: `agent-runner/prompts/analyze-report.txt`

**Step 1: Create `agent-runner/prompts/analyze-report.txt`**

```
You are an expert QA engineer analyzing Flutter integration test results.
Write a clear, actionable test report for a developer.

You will receive:
1. The git context (what changed)
2. Test log output from flutter test

Write a markdown report with these sections:

## Test Run Summary
- Overall status (pass/fail), tests run/passed/failed, duration

## What Was Tested
- Brief description of the git changes
- Which suites ran (existing vs AI-generated)

## Results
- For failed tests: test name, failure message, likely root cause
- For passing tests: brief confirmation

## Recommendations
- If tests failed: what to investigate
- If tests passed: confidence level and coverage gaps

Keep it under 400 words. Use bullet points. Be direct and technical.
Output ONLY the markdown report.
```

**Step 2: Replace `cmdAnalyzeReport` stub**

```javascript
async function cmdAnalyzeReport() {
  const context = CONTEXT_FILE_ARG && existsSync(CONTEXT_FILE_ARG)
    ? JSON.parse(readFileSync(CONTEXT_FILE_ARG, "utf8"))
    : { git: { commits: "unknown", changedFiles: [] } };

  const results = RESULTS_FILE_ARG && existsSync(RESULTS_FILE_ARG)
    ? readFileSync(RESULTS_FILE_ARG, "utf8").slice(0, 15000)
    : "No test results file provided";

  const systemPrompt = readPrompt("analyze-report");
  const userMessage = `Changes context:\n${JSON.stringify({ git: context.git }, null, 2)}\n\nTest results:\n${results}`;

  const report = await callLLM(systemPrompt, userMessage);
  writeOutput(report);
  console.log("[ai-analyzer] Report generated");
}
```

**Step 3: Test analyze-report**

```bash
echo "00:00 +5: All tests passed!" > /tmp/fake-results.log

node /home/douglas/personal/cloud-agent-test/agent-runner/ai-analyzer.js \
  analyze-report \
  --context /tmp/context.json \
  --results /tmp/fake-results.log \
  --output /tmp/report.md
cat /tmp/report.md
# Expected: markdown report with Summary, Results, Recommendations sections
```

**Step 4: Commit**

```bash
git add agent-runner/ai-analyzer.js agent-runner/prompts/analyze-report.txt
git commit -m "feat: implement analyze-report command -- AI generates post-test report"
```

---

## Task 6: Create Android Emulator Setup Script

**Files:**
- Create: `agent-runner/setup-android.sh`

> **EC2 requirement:** The instance type MUST support KVM hardware virtualization. Use `c5.metal` or enable nested virtualization on the launch template. Without KVM, the emulator will run in software-only mode and be unusably slow.

**Step 1: Create `agent-runner/setup-android.sh`**

```bash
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
```

**Step 2: Commit**

```bash
chmod +x agent-runner/setup-android.sh
git add agent-runner/setup-android.sh
git commit -m "feat: add setup-android.sh -- Android SDK + AVD + Flutter (FVM) on EC2"
```

---

## Task 7: Extend `.cloud-agent.yml` Schema

**Files:**
- Modify: `.cloud-agent.yml.example`
- Modify: `/home/douglas/personal/confianca/confianca-app/.cloud-agent.yml` (different repo)

**Step 1: Read current example file**

```bash
cat /home/douglas/personal/cloud-agent-test/.cloud-agent.yml.example
```

**Step 2: Append `ai:` section to `.cloud-agent.yml.example`**

Add at the bottom:

```yaml
# ---------------------------------------------------------------------------
# AI Configuration (optional)
# ---------------------------------------------------------------------------
ai:
  enabled: true

  # LLM provider: claude | gemini | openai
  # The API key is passed via AI_API_KEY env var (set as Lambda environment secret)
  provider: claude
  model: claude-sonnet-4-6

  # What context sources to use when analyzing changes
  context_sources:
    git_diff: true
    git_commits: true
    claude_artifacts: true   # reads .claude/CLAUDE.md if present

  # Smart suite selection -- run only suites relevant to the changes
  smart_selection:
    enabled: true
    fallback: all            # what to do if AI selection fails

  # AI-generated Dart integration tests
  generate_tests:
    enabled: true
    output_dir: integration_test/ai_generated
    flavor: dev              # Flutter flavor to use when running generated tests

  # Post-test analysis report
  report:
    enabled: true
```

**Step 3: Update confianca-app `.cloud-agent.yml`**

```bash
# Read the file first
cat /home/douglas/personal/confianca/confianca-app/.cloud-agent.yml
```

Then append the same `ai:` block (with `provider: claude`, `model: claude-sonnet-4-6`).

**Step 4: Commit both repos**

```bash
# cloud-agent-test repo
cd /home/douglas/personal/cloud-agent-test
git add .cloud-agent.yml.example
git commit -m "feat: extend .cloud-agent.yml schema with ai: configuration section"

# confianca-app repo
cd /home/douglas/personal/confianca/confianca-app
git add .cloud-agent.yml
git commit -m "feat: add AI agent configuration to .cloud-agent.yml"
```

---

## Task 8: Extend `orchestrator/handler.ts`

**Files:**
- Modify: `orchestrator/handler.ts`

**Step 1: Extend `DispatchBody` interface** (currently at line 107)

```typescript
// Add these optional fields:
interface DispatchBody {
  branch: string;
  test_suite?: string;
  ami_id?: string;
  repo_url?: string;
  ai_provider?: string;   // claude | gemini | openai (overrides Lambda env default)
  ai_model?: string;      // model name override
  main_branch?: string;   // default: "main"
}
```

**Step 2: Extend `buildUserData()` call** (currently at line 184)

Add three new Lambda environment variable reads near the top of the file (after line 50):

```typescript
const AI_PROVIDER_ENV = process.env.AI_PROVIDER ?? "claude";
const AI_MODEL_ENV = process.env.AI_MODEL ?? "claude-sonnet-4-6";
const AI_API_KEY_ENV = process.env.AI_API_KEY ?? "";
```

Then extend the `buildUserData()` call in `dispatchHandler`:

```typescript
const userData = buildUserData({
  REPO_URL: repoUrl,
  REPO_BRANCH: body.branch,
  TEST_SUITE: testSuite,
  RUN_ID: runId,
  S3_BUCKET,
  RESULT_QUEUE_URL,
  AWS_REGION: REGION,
  TELEGRAM_BOT_TOKEN,
  TELEGRAM_CHAT_ID,
  AI_PROVIDER: body.ai_provider ?? AI_PROVIDER_ENV,
  AI_MODEL: body.ai_model ?? AI_MODEL_ENV,
  AI_API_KEY: AI_API_KEY_ENV,
  MAIN_BRANCH: body.main_branch ?? "main",
});
```

**Step 3: Add bootstrap downloads to `buildUserData()`** (inside the `if [ ! -f /usr/local/bin/agent-runner.sh ]` block, after line 94)

```typescript
`  aws s3 cp s3://${S3_BUCKET}/bootstrap/ai-analyzer.js /usr/local/bin/ai-analyzer.js`,
`  aws s3 sync s3://${S3_BUCKET}/bootstrap/prompts/ /usr/local/bin/prompts/`,
`  node /usr/local/bin/setup-android.sh 2>&1 | tee /var/log/setup-android.log || true`,
```

Wait — `setup-android.sh` runs as a bash script not node. Fix to:

```typescript
`  aws s3 cp s3://${S3_BUCKET}/bootstrap/setup-android.sh /usr/local/bin/setup-android.sh`,
`  chmod +x /usr/local/bin/setup-android.sh`,
`  /usr/local/bin/setup-android.sh 2>&1 | tee /var/log/setup-android.log || true`,
```

**Step 4: Extend `ResultMessage` interface** (currently at line 315)

```typescript
interface ResultMessage {
  runId: string;
  branch: string;
  testSuite: string;
  status: string;
  finishedAt: string;
  durationSeconds: number;
  s3Prefix: string;
  aiReport?: string;        // S3 URI to report.md
  selectedSuites?: string;  // comma-separated suite names
}
```

**Step 5: Verify TypeScript builds**

```bash
cd /home/douglas/personal/cloud-agent-test/orchestrator
npm run build
# Expected: no TypeScript errors
```

**Step 6: Commit**

```bash
git add orchestrator/handler.ts
git commit -m "feat: extend handler.ts -- AI config env vars, DispatchBody, ResultMessage, bootstrap downloads"
```

---

## Task 9: Modify `agent-runner.sh` — Add AI Phases + Emulator

**Files:**
- Modify: `agent-runner/agent-runner.sh`

Make this in sub-steps to keep diffs reviewable.

### Step 9a: Add new env vars and AI artifact dirs (after line 16)

After `WORK_ROOT=${WORK_ROOT:-/opt/cloud-agent}`, add:

```bash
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
```

Also extend the `mkdir -p` on line 36 to include AI dirs:

```bash
mkdir -p "$VIDEO_DIR" "$SCREENSHOTS_DIR" "$LOGS_DIR" "$AI_DIR" "${AI_DIR}/generated-tests"
```

**Commit:** `git commit -m "feat: add AI env vars and artifact dirs to agent-runner.sh"`

### Step 9b: Add Android emulator functions (after `stop_recording` function, around line 131)

```bash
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
```

**Commit:** `git commit -m "feat: add start_emulator/stop_emulator to agent-runner.sh"`

### Step 9c: Add AI phase functions (after `stop_emulator`, before `run_setup`)

```bash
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
```

**Commit:** `git commit -m "feat: add AI phase functions to agent-runner.sh"`

### Step 9d: Replace the main flow (lines 299-326)

Replace everything from `# Main` to the end of the file with:

```bash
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
```

Also update `send_result()` to include `aiReport` and `selectedSuites` in the SQS message:

```bash
# Replace the message_body= line in send_result():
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
```

**Step 9e: Syntax check and commit**

```bash
bash -n agent-runner/agent-runner.sh
# Expected: no errors

grep -n "collect_context\|ai_select_suites\|ai_generate_tests\|run_selected_suites\|ai_generate_report" \
  agent-runner/agent-runner.sh
# Expected: all functions appear in both definition and main flow

git add agent-runner/agent-runner.sh
git commit -m "feat: integrate AI phases + Android emulator into agent-runner.sh main flow"
```

---

## Task 10: Upload Bootstrap Files to S3 + Deploy

**Files:**
- Create: `scripts/upload-bootstrap.sh`

**Step 1: Find the S3 bucket**

```bash
# Check existing env or terraform output
aws s3 ls | grep -i confianca
# or
cat orchestrator/.env 2>/dev/null || cat orchestrator/.env.local 2>/dev/null
```

**Step 2: Create the upload script**

```bash
#!/usr/bin/env bash
# scripts/upload-bootstrap.sh
# Uploads agent-runner bootstrap files to S3 for EC2 to download.
set -euo pipefail

S3_BUCKET=${S3_BUCKET:?Set S3_BUCKET env var}
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AGENT_DIR="${SCRIPT_DIR}/../agent-runner"

echo "Uploading bootstrap files to s3://${S3_BUCKET}/bootstrap/..."

aws s3 cp "${AGENT_DIR}/agent-runner.sh"    "s3://${S3_BUCKET}/bootstrap/agent-runner.sh"
aws s3 cp "${AGENT_DIR}/ai-analyzer.js"     "s3://${S3_BUCKET}/bootstrap/ai-analyzer.js"
aws s3 cp "${AGENT_DIR}/setup-android.sh"   "s3://${S3_BUCKET}/bootstrap/setup-android.sh"
aws s3 sync "${AGENT_DIR}/prompts/"         "s3://${S3_BUCKET}/bootstrap/prompts/"

echo "Done."
```

**Step 3: Upload**

```bash
chmod +x scripts/upload-bootstrap.sh
export S3_BUCKET=<bucket-name-from-step-1>
./scripts/upload-bootstrap.sh
```

**Step 4: Commit**

```bash
git add scripts/upload-bootstrap.sh
git commit -m "chore: add upload-bootstrap.sh for S3 deployment of agent files"
```

---

## Task 11: End-to-End Test

**Step 1: Add `AI_API_KEY` to Lambda environment**

```bash
# Set via AWS console or CLI:
aws lambda update-function-configuration \
  --function-name <your-orchestrator-function-name> \
  --environment "Variables={AI_API_KEY=sk-ant-...,AI_PROVIDER=claude,AI_MODEL=claude-sonnet-4-6}"
```

**Step 2: Trigger a test run**

Push a small change to confianca-app develop branch. The existing GitLab CI pipeline will call `POST /agents/run` automatically.

**Step 3: Watch Telegram for this notification sequence**

1. "📦 Cloning repo"
2. "🔍 Collecting change context"
3. "🧠 AI selecting test suites" -> "✅ Suites selected: login"
4. "✍️ AI generating Dart integration test" -> "✅ Test generated"
5. "📱 Starting Android emulator" -> "📱 Emulator ready (booted in Xs)"
6. "⚙️ Running setup"
7. "🧪 Running tests (Suites: login)"
8. "🤖 Running AI-generated tests"
9. "📊 AI analyzing test results"
10. "📋 AI Test Report ..."
11. "🏁 Tests finished -- completed"

**Step 4: Verify S3 artifacts**

```bash
RUN_ID=<from Telegram message>
aws s3 ls s3://${S3_BUCKET}/${RUN_ID}/ai/
# Expected:
#   context.json
#   selected-suites.json
#   generated-tests/ai_generated_test.dart
#   report.md

aws s3 cp s3://${S3_BUCKET}/${RUN_ID}/ai/report.md /tmp/report.md
cat /tmp/report.md
```

---

## Known Limitations and Follow-ups

1. **EC2 instance type must support KVM.** Update the launch template to use `c5.metal` or enable nested virtualization. Without it, the emulator runs in software mode and is too slow for CI.

2. **First run is slow.** Android SDK + AVD download takes ~10 minutes. For production: pre-bake a custom AMI with `setup-android.sh` already run, then use `ami_id` in the dispatch call. The `buildUserData()` bootstrap block is skipped when the AMI already has the files.

3. **`integration_test/ai_generated/` should be gitignored** in confianca-app:
   ```bash
   echo "integration_test/ai_generated/" >> /home/douglas/personal/confianca/confianca-app/.gitignore
   ```

4. **`AI_API_KEY` is a secret.** Store in AWS SSM Parameter Store and inject at Lambda startup. Never commit to git or expose in EC2 userdata logs (the value is set via env var, not echoed).

5. **Cost:** c5.xlarge = $0.17/hr. With emulator boot (~5min) + tests (~10min) = ~15-20min per run = ~$0.04-0.06/run. The existing Telegram cost report already tracks this.

6. **Haiku for suite selection, Sonnet for test generation.** `select-suites` is simple JSON reasoning (use `claude-haiku-4-5-20251001`). `generate-tests` needs code quality (use `claude-sonnet-4-6`). `analyze-report` is medium complexity (haiku is fine). Set different `AI_MODEL` per command in ai-analyzer.js if cost is a concern.
