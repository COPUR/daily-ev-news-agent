import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  enableMcpInfoLogging,
  installMcpCliNotificationHandlers,
} from "./mcpCliNotifications.mjs";
import { installMcpClientRoots, mcpRootsFromCsv } from "./mcpClientRoots.mjs";

const nodejsRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(nodejsRoot, "..");
const transport = new StdioClientTransport({
  command: path.join(repoRoot, "scripts", "mcp-business-intelligence.sh"),
  cwd: repoRoot,
  env: {
    ...process.env,
    DOTENV_CONFIG_QUIET: "true",
  },
  stderr: "pipe",
});
const client = new Client({ name: "daily-ev-business-smoke", version: "1.0.0" }, {
  capabilities: { roots: { listChanged: true } },
});
installMcpClientRoots(client, mcpRootsFromCsv(process.env.DAILY_EV_MCP_ROOTS_CSV));
const observedRequest = installMcpCliNotificationHandlers(client);
let stderr = "";
transport.stderr?.on("data", (chunk) => {
  stderr = `${stderr}${String(chunk)}`.slice(-2_000);
});

try {
  await client.connect(transport);
  await enableMcpInfoLogging(client);
  const tools = await client.listTools();
  const prompts = await client.listPrompts();
  const resources = await client.listResources();
  const monitorPrompt = await client.getPrompt({
    name: "monitor_tesla_nvidia_battery_physical_ai",
    arguments: { days: "3", language: "tr" },
  });
  const news = await client.callTool({
    name: "search_business_news",
    arguments: { days: 3, limit: 5 },
  }, undefined, observedRequest);
  const brief = await client.callTool({
    name: "get_daily_business_brief",
    arguments: { language: "tr" },
  }, undefined, observedRequest);
  const report = await client.callTool({
    name: "get_pipeline_business_report",
    arguments: {},
  }, undefined, observedRequest);
  const latest = await client.readResource({ uri: "business://daily/latest" });

  if (news.isError || brief.isError || report.isError) {
    throw new Error("One or more read-only MCP smoke queries failed.");
  }

  const newsData = news.structuredContent?.data ?? {};
  const briefData = brief.structuredContent?.data ?? null;
  const reportData = report.structuredContent?.data ?? null;
  console.log(JSON.stringify({
    server: client.getServerVersion(),
    tools: tools.tools.map((tool) => ({ name: tool.name, readOnly: tool.annotations?.readOnlyHint === true })),
    prompts: prompts.prompts.map((prompt) => prompt.name),
    monitorPromptReady: monitorPrompt.messages.length === 1,
    resources: resources.resources.map((resource) => resource.uri),
    news: {
      returned: Array.isArray(newsData.items) ? newsData.items.length : 0,
      total: Number(newsData.total ?? 0),
    },
    brief: briefData ? { postDate: briefData.postDate, language: briefData.language, articleCount: briefData.articles?.length ?? 0 } : null,
    pipeline: reportData ? { runId: reportData.runId, status: reportData.status, counts: reportData.counts } : null,
    latestResourceReadable: latest.contents.length === 1,
  }, null, 2));
} catch (error) {
  const name = error instanceof Error ? error.name : "Error";
  const diagnostic = stderr.trim() ? " Server diagnostics were written to stderr." : "";
  throw new Error(`Business intelligence MCP smoke failed (${name}).${diagnostic}`);
} finally {
  await client.close().catch(() => undefined);
}
