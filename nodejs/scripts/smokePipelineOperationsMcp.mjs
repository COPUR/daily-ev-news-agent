import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  enableMcpInfoLogging,
  installMcpCliNotificationHandlers,
} from "./mcpCliNotifications.mjs";

const nodejsRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(nodejsRoot, "..");
const sourceIds = String(process.env.PIPELINE_MCP_SMOKE_SOURCE_IDS_CSV || "")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);
const induce = String(process.env.PIPELINE_MCP_INDUCE || "").toLowerCase() === "true";
const confirm = String(process.env.PIPELINE_MCP_CONFIRM_MUTATIONS || "").toLowerCase() === "true";
const transport = new StdioClientTransport({
  command: path.join(repoRoot, "scripts", "mcp-pipeline-operations.sh"),
  cwd: repoRoot,
  env: { ...process.env, DOTENV_CONFIG_QUIET: "true" },
  stderr: "pipe",
});
const client = new Client({ name: "daily-ev-pipeline-operations-smoke", version: "1.0.0" }, {
  capabilities: { elicitation: { form: {} } },
});
const observedRequest = installMcpCliNotificationHandlers(client);
client.setRequestHandler(ElicitRequestSchema, async (request) => {
  if (!induce || !confirm) return { action: "decline" };
  const phrase = request.params.message.match(/Enter exactly: (RUN_PIPELINE\|[^\n]+)/)?.[1];
  if (!phrase) return { action: "cancel" };
  return {
    action: "accept",
    content: { acknowledgeIngestionOnly: true, confirmation: phrase },
  };
});
let stderr = "";

try {
  await client.connect(transport);
  await enableMcpInfoLogging(client);
  transport.stderr?.on("data", (chunk) => {
    stderr = `${stderr}${String(chunk)}`.slice(-2_000);
  });
  const tools = await client.listTools();
  const expected = [
    "preview_pipeline_run",
    "trigger_ingestion_pipeline",
    "get_pipeline_run_status",
    "retry_failed_sources",
  ];
  const actual = tools.tools.map((tool) => tool.name);
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error("Pipeline MCP tool allowlist mismatch.");

  const preview = await client.callTool({
    name: "preview_pipeline_run",
    arguments: { operation: "trigger", ...(sourceIds.length ? { sourceIds } : {}) },
  }, undefined, observedRequest);
  if (preview.isError) throw new Error("Pipeline preview failed.");

  let trigger = null;
  if (induce) {
    trigger = await client.callTool({
      name: "trigger_ingestion_pipeline",
      arguments: {
        idempotencyKey: `smoke-${new Date().toISOString().replace(/[^0-9]/g, "").slice(0, 14)}`,
        reason: "Explicit pipeline operations smoke validation",
        ...(sourceIds.length ? { sourceIds } : {}),
      },
    }, undefined, observedRequest);
    if (trigger.isError) throw new Error("Pipeline trigger smoke failed.");
  }

  let status = null;
  const commandId = String(process.env.PIPELINE_MCP_STATUS_COMMAND_ID || "").trim();
  if (commandId) {
    status = await client.callTool({
      name: "get_pipeline_run_status",
      arguments: { commandId },
    }, undefined, observedRequest);
    if (status.isError) throw new Error("Pipeline status smoke failed.");
  }

  console.log(JSON.stringify({
    server: client.getServerVersion(),
    tools: tools.tools.map((tool) => ({
      name: tool.name,
      readOnly: tool.annotations?.readOnlyHint === true,
      idempotent: tool.annotations?.idempotentHint === true,
    })),
    preview: preview.structuredContent?.data ?? null,
    mutationRequested: induce,
    mutationConfirmed: induce && confirm,
    trigger: trigger?.structuredContent?.data ?? null,
    status: status?.structuredContent?.data ?? null,
  }, null, 2));
} catch (error) {
  const name = error instanceof Error ? error.name : "Error";
  const diagnostic = stderr.trim() ? " Server diagnostics were written to stderr." : "";
  throw new Error(`Pipeline operations MCP smoke failed (${name}).${diagnostic}`);
} finally {
  await client.close().catch(() => undefined);
}
