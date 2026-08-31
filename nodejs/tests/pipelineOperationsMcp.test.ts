import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema, LoggingMessageNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPipelineOperationsMcpServer } from "../src/pipelineMcp/pipelineOperationsMcp.js";
import type { PipelineOperationsRepositoryPort } from "../src/services/pipelineOperations/ports.js";
import { PipelineOperationsService } from "../src/services/pipelineOperations/service.js";
import {
  PIPELINE_OPERATION_SCOPE,
  type PipelineOperationCommand,
  type PipelineOperator,
} from "../src/services/pipelineOperations/types.js";

const operator: PipelineOperator = {
  actorId: "operator:alice",
  clientId: "daily_ev_pipeline_ops:local_stdio",
  scopes: [PIPELINE_OPERATION_SCOPE],
  tokenId: "token-jti",
  expiresAt: "2026-08-22T13:00:00.000Z",
};

function repository(): PipelineOperationsRepositoryPort {
  const commands = new Map<string, PipelineOperationCommand>();
  return {
    listEnabledSources: vi.fn(async (ids) => (ids?.length ? ids : ["source-a", "source-b"])
      .map((id) => ({ id, name: id, sourceType: "rss" }))),
    findRun: vi.fn(async (runId) => runId === "failed-run" ? {
      runId,
      status: "partial" as const,
      startedAt: "2026-08-22T10:00:00.000Z",
      finishedAt: "2026-08-22T10:01:00.000Z",
      stage: "ingestion",
      traceId: "trace-failed-run",
      counts: { itemsIngested: 1, itemsNormalized: 1, duplicates: 0, errors: 1 },
      sourceOutcomes: [
        { sourceId: "source-a", errorsCount: 0, skipped: false, outcome: "success" },
        { sourceId: "source-b", errorsCount: 1, skipped: false, outcome: "failed" },
      ],
    } : [...commands.values()].find((command) => command.runId === runId) ? {
      runId,
      status: "running" as const,
      startedAt: "2026-08-22T12:00:00.000Z",
      finishedAt: null,
      stage: "ingestion",
      traceId: "trace-running-run",
      counts: { itemsIngested: 0, itemsNormalized: 0, duplicates: 0, errors: 0 },
      sourceOutcomes: [],
    } : null),
    policySnapshot: vi.fn(async () => ({ activeCommandId: null, activeRunId: null, latestAcceptedAt: null, acceptedByActorLastHour: 0 })),
    acceptCommand: vi.fn(async ({ command }) => {
      const existing = [...commands.values()].find((item) => item.actorId === command.actorId
        && item.operation === command.operation
        && item.idempotencyKey === command.idempotencyKey);
      if (existing) return existing.requestHash === command.requestHash
        ? { outcome: "reused" as const, command: existing }
        : { outcome: "idempotency_conflict" as const };
      commands.set(command.commandId, command);
      return { outcome: "accepted" as const, command };
    }),
    findIdempotentCommand: vi.fn(async ({ actorId, operation, idempotencyKey }) => [...commands.values()].find((item) => (
      item.actorId === actorId && item.operation === operation && item.idempotencyKey === idempotencyKey
    )) || null),
    findCommand: vi.fn(async (commandId) => commands.get(commandId) || null),
    deliveryStatus: vi.fn(async () => "pending" as const),
    recordRejectedDecision: vi.fn(async () => undefined),
  };
}

describe("Pipeline operations MCP", () => {
  const closes: Array<() => Promise<void>> = [];
  afterEach(async () => Promise.all(closes.splice(0).map((close) => close())));

  async function connected(options: { elicitation?: boolean; authorize?: () => Promise<PipelineOperator> } = {}) {
    const repo = repository();
    const service = new PipelineOperationsService(repo, () => new Date("2026-08-22T12:00:00.000Z"), {
      commandId: () => "pipeline_cmd_test_123",
      runId: () => "pipeline_run_test_123",
      correlationId: () => "pipeline_correlation_test_123",
    });
    const authorize = vi.fn(options.authorize || (async () => operator));
    const server = createPipelineOperationsMcpServer(service, { authorize });
    const client = new Client(
      { name: "pipeline-operations-test", version: "1.0.0" },
      options.elicitation === false ? undefined : { capabilities: { elicitation: { form: {} } } },
    );
    const logs: unknown[] = [];
    client.setNotificationHandler(LoggingMessageNotificationSchema, (notification) => logs.push(notification.params.data));
    if (options.elicitation !== false) {
      client.setRequestHandler(ElicitRequestSchema, async (request) => {
        const phrase = request.params.message.match(/Enter exactly: (RUN_PIPELINE\|[^\n]+)/)?.[1];
        expect(phrase).toBeTruthy();
        return {
          action: "accept" as const,
          content: { acknowledgeIngestionOnly: true, confirmation: phrase },
        };
      });
    }
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    closes.push(async () => { await client.close(); await server.close(); });
    return { client, repo, authorize, logs };
  }

  it("exposes only the four governed tools with mutation hints", async () => {
    const { client } = await connected();
    const tools = await client.listTools();

    expect(tools.tools.map((tool) => tool.name)).toEqual([
      "preview_pipeline_run",
      "trigger_ingestion_pipeline",
      "get_pipeline_run_status",
      "retry_failed_sources",
    ]);
    expect(tools.tools.find((tool) => tool.name === "preview_pipeline_run")?.annotations?.readOnlyHint).toBe(true);
    expect(tools.tools.find((tool) => tool.name === "trigger_ingestion_pipeline")?.annotations).toMatchObject({
      readOnlyHint: false,
      idempotentHint: true,
    });
    expect(client.getInstructions()).toMatch(/never calls pipeline workers/i);
  });

  it("authorizes previews and emits bounded progress and safe logs", async () => {
    const { client, authorize, logs } = await connected();
    const progress: number[] = [];
    const result = await client.callTool(
      { name: "preview_pipeline_run", arguments: { operation: "trigger", sourceIds: ["source-a"] } },
      undefined,
      { onprogress: (update) => progress.push(update.progress) },
    );

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ data: { ready: true, sourceIds: ["source-a"], sourceCount: 1 } });
    expect(authorize).toHaveBeenCalledOnce();
    expect(progress).toEqual([10, 30, 55, 100]);
    expect(logs).toEqual(expect.arrayContaining([expect.objectContaining({ event: "pipeline.preview.completed", total: 1 })]));
    expect(JSON.stringify(logs)).not.toContain("source-a");
  });

  it("persists a trigger receipt only after exact form confirmation and supports status", async () => {
    const { client, repo } = await connected();
    const result = await client.callTool({
      name: "trigger_ingestion_pipeline",
      arguments: { idempotencyKey: "manual-run-000001", reason: "Refresh approved sources", sourceIds: ["source-a"] },
    });

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      data: { accepted: true, receipt: { commandId: "pipeline_cmd_test_123", status: "accepted", sourceCount: 1 } },
    });
    expect(repo.acceptCommand).toHaveBeenCalledOnce();

    const status = await client.callTool({
      name: "get_pipeline_run_status",
      arguments: { commandId: "pipeline_cmd_test_123" },
    });
    expect(status.structuredContent).toMatchObject({
      data: { commandId: "pipeline_cmd_test_123", deliveryStatus: "pending", run: { status: "running" } },
    });
  });

  it("derives retries from persisted failures and rejects client-supplied retry source IDs", async () => {
    const { client, repo } = await connected();
    const accepted = await client.callTool({
      name: "retry_failed_sources",
      arguments: { originalRunId: "failed-run", idempotencyKey: "retry-run-000001", reason: "Retry failed source" },
    });
    expect(accepted.structuredContent).toMatchObject({ data: { accepted: true, receipt: { sourceCount: 1 } } });
    expect(repo.acceptCommand).toHaveBeenCalledWith(expect.objectContaining({
      command: expect.objectContaining({ sourceIds: ["source-b"], originalRunId: "failed-run" }),
    }));

    const injected = await client.callTool({
      name: "retry_failed_sources",
      arguments: {
        originalRunId: "failed-run",
        idempotencyKey: "retry-run-000002",
        reason: "Retry failed source",
        sourceIds: ["source-a"],
      },
    });
    expect(injected.isError).toBe(true);
    expect(repo.acceptCommand).toHaveBeenCalledTimes(1);
  });

  it("fails before persistence without elicitation or a valid operator session", async () => {
    const withoutElicitation = await connected({ elicitation: false });
    const noForm = await withoutElicitation.client.callTool({
      name: "trigger_ingestion_pipeline",
      arguments: { idempotencyKey: "manual-run-000003", reason: "Refresh approved sources" },
    });
    expect(noForm.isError).toBe(true);
    expect(withoutElicitation.repo.acceptCommand).not.toHaveBeenCalled();

    const unauthorized = await connected({ authorize: async () => { throw new Error("token hash leaked"); } });
    const denied = await unauthorized.client.callTool({ name: "preview_pipeline_run", arguments: { operation: "trigger" } });
    expect(denied.isError).toBe(true);
    expect(JSON.stringify(denied.content)).toMatch(/valid local operator session/i);
    expect(JSON.stringify(denied.content)).not.toContain("token hash leaked");
    expect(unauthorized.repo.listEnabledSources).not.toHaveBeenCalled();
  });
});
