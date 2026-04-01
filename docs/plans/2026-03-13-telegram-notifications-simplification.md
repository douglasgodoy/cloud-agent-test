# Telegram Notifications Simplification — Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Reduce 26 Telegram notification points to 4 per run + 2 operational alerts.

**Architecture:** Pure deletion — remove `notify_telegram` calls from shell scripts and one intermediate `sendTelegramNotification` from handler.ts. No new code.

**Tech Stack:** TypeScript (Lambda handler), Bash (agent-runner scripts)

---

### Task 1: Remove intermediate FTL notification from handler.ts

**Files:**
- Modify: `orchestrator/handler.ts` (~lines 507-517)

**Step 1: Remove the FTL-started notification block**

Find and delete this block (around lines 507-517):
```ts
        // Notify Telegram that FTL has started
        await sendTelegramNotification({
          runId: msg.runId,
          branch: msg.branch,
          testSuite: msg.testSuite,
          status: `Firebase Test Lab started (matrix: ${testMatrixId})`,
          durationSeconds: 0,
          s3Prefix: msg.s3Prefix ?? "",
        });
```

**Step 2: Verify TypeScript compiles**

Run: `cd orchestrator && npx tsc --noEmit`
Expected: No errors

**Step 3: Commit**

```bash
git add orchestrator/handler.ts
git commit -m "refactor: remove intermediate FTL-started Telegram notification"
```

---

### Task 2: Strip notify_telegram calls from agent-runner.sh

**Files:**
- Modify: `agent-runner/agent-runner.sh`

**Step 1: Remove all notify_telegram calls EXCEPT the AI report result**

Remove these `notify_telegram` calls (keep the one at ~line 312 with `📋 *AI Test Report*`):

1. `start_emulator` — "Starting Android emulator" (~line 162)
2. `start_emulator` — "Emulator boot timeout" (~line 181)
3. `start_emulator` — "Emulator ready" (~line 187)
4. `collect_context` — "Collecting change context" (~line 205)
5. `collect_context` — "Context collected" (~line 216)
6. `ai_select_suites` — "AI selecting test suites" (~line 223)
7. `ai_select_suites` — "Suites selected" (~line 236)
8. `ai_generate_tests` — "AI generating Dart integration test" (~line 244)
9. `ai_generate_tests` — "Test generated" (~line 257)
10. `run_selected_suites` — "Running suite" (~line 269)
11. `run_generated_tests` — "Running AI-generated tests" (~line 285)
12. `ai_generate_report` — "AI analyzing test results" (~line 300)
13. `finalize` — "Tests finished" (~line 465)
14. main — "Cloning repo" (~line 488)
15. main — "Running setup" (~line 507)
16. main — "Running tests" (~line 515)

**KEEP this one** (~line 312):
```bash
    notify_telegram "📋 *AI Test Report*
${preview}
*Run ID:* \`${RUN_ID}\`"
```

**Step 2: Verify script syntax**

Run: `bash -n agent-runner/agent-runner.sh`
Expected: No syntax errors

**Step 3: Commit**

```bash
git add agent-runner/agent-runner.sh
git commit -m "refactor: remove step-by-step Telegram notifications from agent-runner.sh"
```

---

### Task 3: Strip notify_telegram calls from agent-runner-ftl.sh

**Files:**
- Modify: `agent-runner/agent-runner-ftl.sh`

**Step 1: Remove all notify_telegram calls EXCEPT the AI report result**

Remove these `notify_telegram` calls (keep the one at ~line 354 with `📋 *AI Test Report*`):

1. `collect_context` — "Collecting change context" (~line 277)
2. `collect_context` — "Context collected" (~line 288)
3. `ai_select_suites` — "AI selecting test suites" (~line 295)
4. `ai_select_suites` — "Suites selected" (~line 308)
5. `ai_generate_tests` — "AI generating Dart integration test" (~line 316)
6. `ai_generate_tests` — "Test generated" (~line 329)
7. `ai_generate_report` — "AI analyzing test results" (~line 336)
8. `build_apks` — "Building APKs" (~line 386)
9. `build_apks` — "APKs built successfully" (~line 453)
10. `send_ftl_trigger` — "Firebase Test Lab triggered" (~line 501)
11. `poll_ftl_results` — "Firebase Test Lab timeout" (~line 528)
12. `poll_ftl_results` — FTL passed/failed (~line 543)
13. `finalize` — "Build + FTL run finished" (~line 691)
14. main — "Cloning repo (FTL build mode)" (~line 714)
15. main — "Running setup" (~line 845)

**KEEP this one** (~line 354):
```bash
    notify_telegram "📋 *AI Test Report*
${preview}
*Run ID:* \`${RUN_ID}\`"
```

**Step 2: Verify script syntax**

Run: `bash -n agent-runner/agent-runner-ftl.sh`
Expected: No syntax errors

**Step 3: Commit**

```bash
git add agent-runner/agent-runner-ftl.sh
git commit -m "refactor: remove step-by-step Telegram notifications from agent-runner-ftl.sh"
```

---

### Task 4: Build and verify deployment bundle

**Step 1: Build Lambda bundle**

Run: `cd orchestrator && npm run build`
Expected: Clean build, no errors

**Step 2: Commit (if any build output changed)**

```bash
git add -A
git commit -m "refactor: simplify Telegram notifications — 26 calls down to 6"
```
