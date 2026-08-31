import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CreateMessageRequestSchema, ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createEditorialSamplingCallback } from "../dist/mcpClient/editorialSamplingCallback.js";
import { llmGatewayService } from "../dist/services/llmGateway/index.js";
import {
  enableMcpInfoLogging,
  installMcpCliNotificationHandlers,
} from "./mcpCliNotifications.mjs";
import { installMcpClientRoots, mcpRootsFromCsv } from "./mcpClientRoots.mjs";

const nodejsRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(nodejsRoot, "..");
const transport = new StdioClientTransport({
  command: path.join(repoRoot, "scripts", "mcp-editorial-hitl.sh"),
  cwd: repoRoot,
  env: { ...process.env, DOTENV_CONFIG_QUIET: "true" },
  stderr: "pipe",
});
const client = new Client({ name: "daily-ev-editorial-hitl-smoke", version: "1.0.0" }, {
  capabilities: { elicitation: { form: {} }, sampling: {}, roots: { listChanged: true } },
});
installMcpClientRoots(client, mcpRootsFromCsv(process.env.DAILY_EV_MCP_ROOTS_CSV));
const observedRequest = installMcpCliNotificationHandlers(client);
client.setRequestHandler(ElicitRequestSchema, async () => ({ action: "decline" }));
const samplingCallback = createEditorialSamplingCallback(llmGatewayService);
client.setRequestHandler(CreateMessageRequestSchema, async (request) => samplingCallback(request.params));
let stderr = "";

try {
  await client.connect(transport);
  await enableMcpInfoLogging(client);
  transport.stderr?.on("data", (chunk) => {
    stderr = `${stderr}${String(chunk)}`.slice(-2_000);
  });
  const tools = await client.listTools();
  const before = await client.callTool({
    name: "list_tesla_x_approval_queue",
    arguments: { hours: 21, status: "pending_approval", limit: 5 },
  }, undefined, observedRequest);
  let preparation = null;
  if (String(process.env.EDITORIAL_MCP_INDUCE || "").toLowerCase() === "true") {
    preparation = await client.callTool({
      name: "prepare_tesla_x_drafts",
      arguments: { hours: 21, maxItems: 5, language: "tr" },
    }, undefined, observedRequest);
    if (preparation.isError) throw new Error("Editorial preparation tool failed.");
  }
  const after = await client.callTool({
    name: "list_tesla_x_approval_queue",
    arguments: { hours: 21, status: "pending_approval", limit: 5 },
  }, undefined, observedRequest);
  let reviewDecline = null;
  const reviewDraftId = String(process.env.EDITORIAL_MCP_REVIEW_DECLINE_DRAFT_ID || "").trim();
  if (reviewDraftId) {
    reviewDecline = await client.callTool({
      name: "review_tesla_x_draft",
      arguments: { draftId: reviewDraftId },
    }, undefined, observedRequest);
    if (reviewDecline.isError) throw new Error("Editorial review-decline smoke failed.");
  }
  if (before.isError || after.isError) throw new Error("Editorial queue read tool failed.");

  console.log(JSON.stringify({
    server: client.getServerVersion(),
    tools: tools.tools.map((tool) => ({
      name: tool.name,
      readOnly: tool.annotations?.readOnlyHint === true,
      destructive: tool.annotations?.destructiveHint === true,
    })),
    before: before.structuredContent?.data ?? [],
    preparation: preparation?.structuredContent?.data ?? null,
    reviewDecline: reviewDecline?.structuredContent?.data ?? null,
    after: after.structuredContent?.data ?? [],
  }, null, 2));
} catch (error) {
  const name = error instanceof Error ? error.name : "Error";
  const diagnostic = stderr.trim() ? " Server diagnostics were written to stderr." : "";
  throw new Error(`Editorial HITL MCP smoke failed (${name}).${diagnostic}`);
} finally {
  await client.close().catch(() => undefined);
}
