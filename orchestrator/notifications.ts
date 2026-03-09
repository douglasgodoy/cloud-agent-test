// ---------------------------------------------------------------------------
// Notifications — Slack & GitLab integration (best-effort, never throws)
// ---------------------------------------------------------------------------

const SLACK_WEBHOOK_URL = process.env.SLACK_WEBHOOK_URL ?? "";
const GITLAB_API_URL = process.env.GITLAB_API_URL ?? "";
const GITLAB_API_TOKEN = process.env.GITLAB_API_TOKEN ?? "";
const GITLAB_PROJECT_ID = process.env.GITLAB_PROJECT_ID ?? "";
const S3_BUCKET = process.env.S3_BUCKET ?? "";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface RunResult {
  runId: string;
  branch: string;
  testSuite: string;
  status: string; // "completed" | "failed" | "timeout"
  durationSeconds: number;
  s3Prefix: string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function formatDuration(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}m ${s}s`;
}

function statusEmoji(status: string): string {
  switch (status) {
    case "completed":
      return "✅ completed";
    case "failed":
      return "❌ failed";
    case "timeout":
      return "⏰ timeout";
    default:
      return status;
  }
}

function artifactConsoleUrl(runId: string): string {
  return `https://s3.console.aws.amazon.com/s3/buckets/${S3_BUCKET}?prefix=${runId}/`;
}

// ---------------------------------------------------------------------------
// Slack
// ---------------------------------------------------------------------------

export async function sendSlackNotification(
  result: RunResult,
): Promise<void> {
  if (!SLACK_WEBHOOK_URL) return;

  const duration = formatDuration(result.durationSeconds);
  const url = artifactConsoleUrl(result.runId);

  const text = [
    `*Cloud Agent Report — ${result.testSuite} E2E*`,
    `*Branch:* ${result.branch} | *Duration:* ${duration} | *Status:* ${statusEmoji(result.status)}`,
    `*Suite:* ${result.testSuite} | *Run ID:* \`${result.runId}\``,
    "",
    `<${url}|View Artifacts>`,
  ].join("\n");

  try {
    const resp = await fetch(SLACK_WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });

    if (!resp.ok) {
      console.error(
        `Slack notification failed: ${resp.status} ${resp.statusText}`,
      );
    }
  } catch (err) {
    console.error("Slack notification error:", err);
  }
}

// ---------------------------------------------------------------------------
// GitLab
// ---------------------------------------------------------------------------

export async function sendGitLabComment(
  result: RunResult,
): Promise<void> {
  if (!GITLAB_API_URL || !GITLAB_API_TOKEN || !GITLAB_PROJECT_ID) return;

  const duration = formatDuration(result.durationSeconds);
  const url = artifactConsoleUrl(result.runId);

  const body = [
    `### Cloud Agent Report — ${result.testSuite} E2E`,
    "",
    `**Branch:** ${result.branch} | **Duration:** ${duration} | **Status:** ${result.status}`,
    "",
    "| Detail | Value |",
    "|--------|-------|",
    `| Suite | ${result.testSuite} |`,
    `| Run ID | \`${result.runId}\` |`,
    "",
    `[View Artifacts](${url})`,
    "",
    "---",
    "_Automated by Cloud Agent Orchestrator_",
  ].join("\n");

  try {
    // Find open MRs for the branch
    const mrUrl =
      `${GITLAB_API_URL}/projects/${GITLAB_PROJECT_ID}/merge_requests` +
      `?source_branch=${encodeURIComponent(result.branch)}&state=opened`;

    const mrResp = await fetch(mrUrl, {
      headers: { "PRIVATE-TOKEN": GITLAB_API_TOKEN },
    });

    if (!mrResp.ok) {
      console.error(
        `GitLab MR lookup failed: ${mrResp.status} ${mrResp.statusText}`,
      );
      return;
    }

    const mrs = (await mrResp.json()) as { iid: number }[];
    if (mrs.length === 0) return;

    for (const mr of mrs) {
      const noteUrl =
        `${GITLAB_API_URL}/projects/${GITLAB_PROJECT_ID}/merge_requests/${mr.iid}/notes`;

      const noteResp = await fetch(noteUrl, {
        method: "POST",
        headers: {
          "PRIVATE-TOKEN": GITLAB_API_TOKEN,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ body }),
      });

      if (!noteResp.ok) {
        console.error(
          `GitLab comment failed for MR !${mr.iid}: ${noteResp.status} ${noteResp.statusText}`,
        );
      }
    }
  } catch (err) {
    console.error("GitLab notification error:", err);
  }
}
