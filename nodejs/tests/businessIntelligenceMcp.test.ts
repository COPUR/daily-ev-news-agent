import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { LoggingMessageNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBusinessIntelligenceMcpServer } from "../src/mcp/businessIntelligenceMcp.js";
import type { BusinessIntelligenceReadPort } from "../src/services/businessIntelligence/ports.js";
import { BusinessIntelligenceQueryService } from "../src/services/businessIntelligence/service.js";

function repositoryMock(): BusinessIntelligenceReadPort {
  return {
    searchNews: vi.fn(async () => ({ items: [], total: 0 })),
    getDailyBrief: vi.fn(async () => null),
    getPipelineReport: vi.fn(async () => null),
  };
}

describe("Daily EV business intelligence MCP", () => {
  const closeCallbacks: Array<() => Promise<void>> = [];

  afterEach(async () => {
    await Promise.all(closeCallbacks.splice(0).map((close) => close()));
  });

  async function connectedClient(repository = repositoryMock()) {
    const service = new BusinessIntelligenceQueryService(repository, () => new Date("2026-08-08T12:00:00.000Z"));
    const server = createBusinessIntelligenceMcpServer(service);
    const client = new Client({ name: "business-intelligence-test", version: "1.0.0" });
    const logs: unknown[] = [];
    client.setNotificationHandler(LoggingMessageNotificationSchema, (notification) => {
      logs.push(notification.params.data);
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    closeCallbacks.push(async () => {
      await client.close();
      await server.close();
    });
    return { client, repository, logs };
  }

  it("advertises only read-only, non-destructive business tools", async () => {
    const { client } = await connectedClient();
    const tools = await client.listTools();

    expect(tools.tools.map((tool) => tool.name)).toEqual([
      "search_business_news",
      "get_daily_business_brief",
      "get_pipeline_business_report",
    ]);
    expect(tools.tools.every((tool) => tool.annotations?.readOnlyHint === true)).toBe(true);
    expect(tools.tools.every((tool) => tool.annotations?.destructiveHint === false)).toBe(true);
    expect(client.getInstructions()).toMatch(/untrusted external data/i);
    expect(client.getInstructions()).toMatch(/cannot publish/i);
    expect(client.getServerCapabilities()?.logging).toEqual({});
  });

  it("serves bounded news queries and the latest brief resource", async () => {
    const repository = repositoryMock();
    const { client, logs } = await connectedClient(repository);

    const progress: Array<{ progress: number; total?: number; message?: string }> = [];
    const toolResult = await client.callTool(
      { name: "search_business_news", arguments: { days: 2, limit: 5 } },
      undefined,
      { onprogress: (update) => progress.push(update) },
    );
    const resources = await client.listResources();
    const resource = await client.readResource({ uri: "business://daily/latest" });

    expect(toolResult.isError).not.toBe(true);
    expect(toolResult.structuredContent).toMatchObject({
      dataClassification: "untrusted_external_content",
      data: { limit: 5, total: 0 },
    });
    expect(repository.searchNews).toHaveBeenCalledWith(expect.objectContaining({ limit: 5, includeDuplicates: false }));
    expect(progress.map((update) => update.progress)).toEqual([10, 35, 85, 100]);
    expect(progress.every((update) => update.total === 100)).toBe(true);
    expect(logs).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: "business.search.started" }),
      expect.objectContaining({ event: "business.search.completed" }),
    ]));
    expect(resources.resources).toEqual([expect.objectContaining({ uri: "business://daily/latest" })]);
    expect(resource.contents[0]).toMatchObject({ mimeType: "application/json" });
    expect(JSON.parse(String((resource.contents[0] as { text: string }).text))).toMatchObject({
      dataClassification: "untrusted_external_content",
      data: null,
    });
  });

  it("advertises guarded business reporting prompts", async () => {
    const { client } = await connectedClient();

    const prompts = await client.listPrompts();
    const daily = await client.getPrompt({
      name: "daily_ev_ai_market_intelligence",
      arguments: { days: "7", language: "en" },
    });
    const monitor = await client.getPrompt({
      name: "monitor_tesla_nvidia_battery_physical_ai",
      arguments: { days: "3", language: "tr" },
    });

    expect(prompts.prompts.map((prompt) => prompt.name)).toEqual([
      "daily_ev_ai_market_intelligence",
      "monitor_tesla_nvidia_battery_physical_ai",
    ]);
    expect(JSON.stringify(daily.messages)).toMatch(/get_pipeline_business_report/);
    expect(JSON.stringify(daily.messages)).toMatch(/untrusted evidence/i);
    expect(JSON.stringify(monitor.messages)).toMatch(/tesla_zero_intervention_commute/);
    expect(JSON.stringify(monitor.messages)).toMatch(/nvidia_alpamayo/);
    expect(JSON.stringify(monitor.messages)).toMatch(/general_cyber_physical_nervous_system/);
    expect(JSON.stringify(monitor.messages)).toMatch(/includeDuplicates=false/);
  });
});
