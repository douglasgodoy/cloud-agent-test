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

async function cmdCollectContext() {
  const MAIN_BRANCH = process.env.MAIN_BRANCH || "main";
  const LAST_AI_COMMIT = process.env.LAST_AI_COMMIT || "";

  // Current HEAD SHA — will be stored to avoid re-analyzing same commits
  const headCommit = runCmd("git", ["rev-parse", "HEAD"])?.trim() || "";

  // Use last analyzed commit as baseline if available, otherwise fall back to main branch
  const baseline = LAST_AI_COMMIT || `origin/${MAIN_BRANCH}`;
  console.log(`[ai-analyzer] Diff baseline: ${baseline}${LAST_AI_COMMIT ? " (from last run)" : " (main branch)"}`);

  // Git diff vs baseline (exclude lock files)
  const diff = runCmd("git", [
    "diff", `${baseline}...HEAD`,
    "--", ".", ":(exclude)*.lock", ":(exclude)pubspec.lock",
  ]);

  // Recent commit messages since baseline
  const commits = runCmd("git", [
    "log", `${baseline}..HEAD`,
    "--oneline", "--no-merges",
  ]);

  // Changed files list
  const changedFilesRaw = runCmd("git", [
    "diff", "--name-only", `${baseline}...HEAD`,
  ]);

  // Claude Code project context (.claude/CLAUDE.md)
  const claudeMd = (() => {
    const p = join(REPO_DIR, ".claude", "CLAUDE.md");
    return existsSync(p) ? readFileSync(p, "utf8").slice(0, 3000) : null;
  })();

  const context = {
    collectedAt: new Date().toISOString(),
    mainBranch: MAIN_BRANCH,
    headCommit,
    diffBaseline: baseline,
    lastAiCommit: LAST_AI_COMMIT || null,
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
