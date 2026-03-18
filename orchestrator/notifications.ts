// ---------------------------------------------------------------------------
// Notifications — Telegram & GitLab integration (best-effort, never throws)
// ---------------------------------------------------------------------------

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN ?? "";
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID ?? "";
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
  aiTestsBranch?: string;   // Branch where AI-generated tests were pushed
  aiTestsMrUrl?: string;    // URL of the MR/PR opened for AI-generated tests
}

// ---------------------------------------------------------------------------
// Cost constants (c5.xlarge on-demand us-east-1)
// ---------------------------------------------------------------------------

const COST_PER_HOUR = 0.17; // USD per hour for c5.xlarge

export function estimateCost(durationSeconds: number): string {
  const hours = durationSeconds / 3600;
  const cost = hours * COST_PER_HOUR;
  return `$${cost.toFixed(4)}`;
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
// Telegram
// ---------------------------------------------------------------------------

export async function sendTelegramMessage(
  text: string,
  retries = 2,
): Promise<void> {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) return;

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const resp = await fetch(
        `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chat_id: TELEGRAM_CHAT_ID,
            text,
            parse_mode: "Markdown",
            disable_web_page_preview: true,
          }),
        },
      );

      if (!resp.ok) {
        const body = await resp.text();
        console.error(`Telegram notification failed: ${resp.status} ${body}`);
      }
      return;
    } catch (err) {
      if (attempt < retries) {
        console.warn(`Telegram send attempt ${attempt + 1} failed, retrying...`);
        await new Promise((r) => setTimeout(r, 500));
        continue;
      }
      console.error("Telegram notification error:", err);
    }
  }
}

export async function sendLaunchNotification(params: {
  runId: string;
  branch: string;
  testSuite: string;
  instanceId: string;
}): Promise<void> {
  const text = [
    `🚀 *Cloud Agent Launched*`,
    "",
    `*Branch:* ${params.branch}`,
    `*Suite:* ${params.testSuite}`,
    `*Run ID:* \`${params.runId}\``,
    `*Instance:* \`${params.instanceId}\``,
    "",
    "⏳ Waiting for EC2 instance to boot...",
  ].join("\n");

  await sendTelegramMessage(text);
}

export async function sendTelegramNotification(
  result: RunResult,
): Promise<void> {
  const duration = formatDuration(result.durationSeconds);
  const cost = estimateCost(result.durationSeconds);
  const url = artifactConsoleUrl(result.runId);

  let text = [
    `*Cloud Agent Report — ${result.testSuite} E2E*`,
    `*Branch:* ${result.branch} | *Duration:* ${duration} | *Status:* ${statusEmoji(result.status)}`,
    `*Suite:* ${result.testSuite} | *Run ID:* \`${result.runId}\``,
    `*Estimated cost:* ${cost}`,
    "",
    `[View Artifacts](${url})`,
  ].join("\n");

  if (result.aiTestsMrUrl) {
    text += `\n🧪 AI Tests MR: ${result.aiTestsMrUrl}`;
  } else if (result.aiTestsBranch) {
    text += `\n🧪 AI Tests: https://git.cubos.io/confianca/confianca-app/-/tree/${result.aiTestsBranch}`;
  }

  await sendTelegramMessage(text);
}

export async function sendTelegramVideo(
  video: Buffer,
  caption: string,
): Promise<void> {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) return;

  const boundary = `----FormBoundary${Date.now().toString(36)}`;
  const parts: Buffer[] = [];

  // chat_id field
  parts.push(Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="chat_id"\r\n\r\n${TELEGRAM_CHAT_ID}\r\n`,
  ));
  // caption field
  parts.push(Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="caption"\r\n\r\n${caption}\r\n`,
  ));
  // parse_mode field
  parts.push(Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="parse_mode"\r\n\r\nMarkdown\r\n`,
  ));
  // video file
  parts.push(Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="video"; filename="test-recording.mp4"\r\nContent-Type: video/mp4\r\n\r\n`,
  ));
  parts.push(video);
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));

  const body = Buffer.concat(parts);

  try {
    const resp = await fetch(
      `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendVideo`,
      {
        method: "POST",
        headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
        body,
      },
    );
    if (!resp.ok) {
      const text = await resp.text();
      console.error(`Telegram sendVideo failed: ${resp.status} ${text}`);
    }
  } catch (err) {
    console.error("Telegram sendVideo error:", err);
  }
}

export async function sendConcurrencyWarning(params: {
  activeCount: number;
  branch: string;
  testSuite: string;
}): Promise<void> {
  const text = [
    `⚠️ *Cost Warning — High Concurrency*`,
    "",
    `*${params.activeCount} instances* already running.`,
    `Launching another for *${params.branch}* (${params.testSuite}).`,
    "",
    `💰 Estimated burn rate: ~$${(params.activeCount * COST_PER_HOUR).toFixed(2)}/hr`,
  ].join("\n");

  await sendTelegramMessage(text);
}

export async function sendTimeoutAlert(params: {
  runIds: string[];
  instanceIds: string[];
}): Promise<void> {
  const costPerInstance = estimateCost(30 * 60); // 30 min timeout
  const totalCost = estimateCost(30 * 60 * params.runIds.length);

  const text = [
    `🔴 *Timeout Alert — Stale Instances Terminated*`,
    "",
    `*${params.runIds.length} run(s)* exceeded the 30-minute timeout.`,
    `*Instances:* ${params.instanceIds.map((id) => `\`${id}\``).join(", ")}`,
    `*Run IDs:* ${params.runIds.map((id) => `\`${id}\``).join(", ")}`,
    "",
    `💸 *Wasted cost:* ~${totalCost} (${costPerInstance} each)`,
  ].join("\n");

  await sendTelegramMessage(text);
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
