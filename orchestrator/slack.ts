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
const SLACK_SIGNING_SECRET = process.env.SLACK_SIGNING_SECRET!;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function slackResponse(
  statusCode: number,
  body: unknown,
): APIGatewayProxyResultV2 {
  return {
    statusCode,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

function verifySlackSignature(
  timestamp: string,
  rawBody: string,
  signature: string,
): boolean {
  // Reject requests older than 5 minutes to prevent replay attacks
  const fiveMinutesAgo = Math.floor(Date.now() / 1000) - 60 * 5;
  if (parseInt(timestamp, 10) < fiveMinutesAgo) {
    return false;
  }

  const sigBasestring = `v0:${timestamp}:${rawBody}`;
  const hmac = crypto
    .createHmac("sha256", SLACK_SIGNING_SECRET)
    .update(sigBasestring)
    .digest("hex");
  const expectedSignature = `v0=${hmac}`;

  return crypto.timingSafeEqual(
    Buffer.from(signature),
    Buffer.from(expectedSignature),
  );
}

function parseFormUrlEncoded(body: string): Record<string, string> {
  const params: Record<string, string> = {};
  for (const pair of body.split("&")) {
    const [key, ...rest] = pair.split("=");
    if (key) {
      params[decodeURIComponent(key)] = decodeURIComponent(
        rest.join("=").replace(/\+/g, " "),
      );
    }
  }
  return params;
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

export async function slackHandler(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  const timestamp = event.headers["x-slack-request-timestamp"] ?? "";
  const signature = event.headers["x-slack-signature"] ?? "";
  const rawBody = event.body ?? "";

  // The body may be base64-encoded by API Gateway / Lambda Function URL
  const decodedBody = event.isBase64Encoded
    ? Buffer.from(rawBody, "base64").toString("utf-8")
    : rawBody;

  // Verify Slack signature
  if (!verifySlackSignature(timestamp, decodedBody, signature)) {
    return slackResponse(401, { message: "Invalid signature" });
  }

  // Parse form-urlencoded body
  const form = parseFormUrlEncoded(decodedBody);
  const commandText = (form.text ?? "").trim();

  // Parse arguments: /test-agent [branch] [suite]
  const parts = commandText.split(/\s+/).filter(Boolean);
  const branch = parts[0] || "develop";
  const suite = parts[1] || "all";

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
      return slackResponse(200, {
        response_type: "ephemeral",
        text: `Failed to launch agent (HTTP ${response.status}). Please try again or check the orchestrator logs.`,
      });
    }

    const result = (await response.json()) as { runId: string };
    runId = result.runId;
  } catch (err) {
    console.error("Failed to call orchestrator API", err);
    return slackResponse(200, {
      response_type: "ephemeral",
      text: "Failed to reach the orchestrator API. Please try again later.",
    });
  }

  return slackResponse(200, {
    response_type: "in_channel",
    text: [
      "\u{1F680} Cloud Agent launched!",
      `*Branch:* ${branch}`,
      `*Suite:* ${suite}`,
      `*Run ID:* ${runId}`,
      "",
      "Results will be posted here when complete.",
    ].join("\n"),
  });
}
