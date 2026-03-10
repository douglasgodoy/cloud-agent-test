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
