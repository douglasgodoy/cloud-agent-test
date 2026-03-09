import crypto from "node:crypto";

import type {
  APIGatewayProxyEventV2,
  APIGatewayProxyResultV2,
} from "aws-lambda";

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

const ORCHESTRATOR_URL = process.env.ORCHESTRATOR_URL!;
const AGENT_API_TOKEN = process.env.AGENT_API_TOKEN!;
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN!;
const TELEGRAM_WEBHOOK_SECRET = process.env.TELEGRAM_WEBHOOK_SECRET ?? "";

// ---------------------------------------------------------------------------
// Telegram types (subset)
// ---------------------------------------------------------------------------

interface TelegramUpdate {
  update_id: number;
  message?: {
    message_id: number;
    chat: { id: number };
    text?: string;
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function jsonResponse(
  statusCode: number,
  body: unknown,
): APIGatewayProxyResultV2 {
  return {
    statusCode,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

function verifyWebhookSecret(event: APIGatewayProxyEventV2): boolean {
  if (!TELEGRAM_WEBHOOK_SECRET) return true; // skip if not configured
  const token = event.headers["x-telegram-bot-api-secret-token"] ?? "";
  return crypto.timingSafeEqual(
    Buffer.from(token),
    Buffer.from(TELEGRAM_WEBHOOK_SECRET),
  );
}

async function sendTelegramReply(
  chatId: number,
  text: string,
): Promise<void> {
  await fetch(
    `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        parse_mode: "Markdown",
      }),
    },
  );
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

export async function telegramHandler(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  // Verify webhook secret header
  if (!verifyWebhookSecret(event)) {
    return jsonResponse(401, { message: "Invalid webhook secret" });
  }

  const rawBody = event.isBase64Encoded
    ? Buffer.from(event.body ?? "", "base64").toString("utf-8")
    : event.body ?? "";

  let update: TelegramUpdate;
  try {
    update = JSON.parse(rawBody);
  } catch {
    return jsonResponse(400, { message: "Invalid JSON" });
  }

  const message = update.message;
  if (!message?.text) {
    return jsonResponse(200, { ok: true }); // ignore non-text updates
  }

  const chatId = message.chat.id;
  const text = message.text.trim();

  // Only handle /test command
  if (!text.startsWith("/test")) {
    return jsonResponse(200, { ok: true });
  }

  // Parse: /test [branch] [suite]
  const parts = text.split(/\s+/).filter(Boolean);
  const branch = parts[1] || "develop";
  const suite = parts[2] || "all";

  // Dispatch to orchestrator API
  let runId: string;
  try {
    const response = await fetch(`${ORCHESTRATOR_URL}/agents/run`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${AGENT_API_TOKEN}`,
      },
      body: JSON.stringify({
        branch,
        test_suite: suite,
      }),
    });

    if (!response.ok) {
      const errorBody = await response.text();
      console.error("Orchestrator API error", response.status, errorBody);
      await sendTelegramReply(
        chatId,
        `Failed to launch agent (HTTP ${response.status}). Please try again or check the orchestrator logs.`,
      );
      return jsonResponse(200, { ok: true });
    }

    const result = (await response.json()) as { runId: string };
    runId = result.runId;
  } catch (err) {
    console.error("Failed to call orchestrator API", err);
    await sendTelegramReply(
      chatId,
      "Failed to reach the orchestrator API. Please try again later.",
    );
    return jsonResponse(200, { ok: true });
  }

  await sendTelegramReply(
    chatId,
    [
      "🚀 *Cloud Agent launched\\!*",
      `*Branch:* ${branch}`,
      `*Suite:* ${suite}`,
      `*Run ID:* \`${runId}\``,
      "",
      "Results will be posted when complete.",
    ].join("\n"),
  );

  return jsonResponse(200, { ok: true });
}
