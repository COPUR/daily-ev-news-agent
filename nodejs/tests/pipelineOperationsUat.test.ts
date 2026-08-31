import fs from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema, LoggingMessageNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import { createPipelineOperationsMcpServer } from "../src/pipelineMcp/pipelineOperationsMcp.js";
import type { PipelineOperationsRepositoryPort } from "../src/services/pipelineOperations/ports.js";
import { PipelineOperationsService } from "../src/services/pipelineOperations/service.js";
import type {
  PipelineOperationCommand,
  PipelineOperationRun,
  PipelineOperationSource,
  PipelineOperator,
} from "../src/services/pipelineOperations/types.js";

const fixture = JSON.parse(fs.readFileSync(new URL("./fixtures/pipelineOperationsUat.json", import.meta.url), "utf8")) as {
  operator: PipelineOperator;
  enabledSources: PipelineOperationSource[];
  failedRun: PipelineOperationRun;
};

class UatRepository implements PipelineOperationsRepositoryPort {
  readonly commands = new Map<string, PipelineOperationCommand>();
  delivery: "pending" | "dispatched" = "pending";

  async listEnabledSources(ids: string[] | null, limit: number) {
    return fixture.enabledSources.filter((source) => !ids || ids.includes(source.id)).slice(0, limit);
  }

  async findRun(runId: string) {
    return runId === fixture.failedRun.runId ? fixture.failedRun : null;
  }

  async policySnapshot(actorId: string) {
    const active = [...this.commands.values()].find((command) => command.active);
    return {
      activeCommandId: active?.commandId ?? null,
      activeRunId: null,
      latestAcceptedAt: null,
      acceptedByActorLastHour: [...this.commands.values()].filter((command) => command.actorId === actorId).length,
    };
  }

  async acceptCommand({ command }: { command: PipelineOperationCommand; cooldownSeconds: number; rateLimitPerHour: number }) {
    const existing = await this.findIdempotentCommand(command);
    if (existing) return existing.requestHash === command.requestHash
      ? { outcome: "reused" as const, command: existing }
      : { outcome: "idempotency_conflict" as const };
    if ([...this.commands.values()].some((item) => item.active)) return { outcome: "active_conflict" as const };
    this.commands.set(command.commandId, command);
    return { outcome: "accepted" as const, command };
  }

  async findIdempotentCommand(input: { actorId: string; operation: string; idempotencyKey: string }) {
    return [...this.commands.values()].find((command) => command.actorId === input.actorId
      && command.operation === input.operation
      && command.idempotencyKey === input.idempotencyKey) ?? null;
  }

  async findCommand(commandId: string) {
    return this.commands.get(commandId) ?? null;
  }

  async deliveryStatus() {
    return this.delivery;
  }

  async recordRejectedDecision() {}

  complete(commandId: string) {
    const command = this.commands.get(commandId);
    if (command) this.commands.set(commandId, { ...command, status: "completed", active: false });
  }
}

describe("Pipeline operations isolated local UAT", () => {
  it("previews, confirms, survives broker delay, replays idempotently, and derives a failed-source retry", async () => {
    const repository = new UatRepository();
    const service = new PipelineOperationsService(repository, () => new Date("2026-08-22T12:00:00.000Z"));
    const server = createPipelineOperationsMcpServer(service, { authorize: async () => fixture.operator });
    const client = new Client({ name: "pipeline-operations-uat", version: "1.0.0" }, {
      capabilities: { elicitation: { form: {} } },
    });
    const logs: unknown[] = [];
    client.setNotificationHandler(LoggingMessageNotificationSchema, (notification) => logs.push(notification.params.data));
    client.setRequestHandler(ElicitRequestSchema, async (request) => ({
      action: "accept",
      content: {
        acknowledgeIngestionOnly: true,
        confirmation: request.params.message.match(/Enter exactly: (RUN_PIPELINE\|[^\n]+)/)?.[1] || "",
      },
    }));
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const tools = await client.listTools();
      expect(tools.tools.map((tool) => tool.name)).toEqual([
        "preview_pipeline_run",
        "trigger_ingestion_pipeline",
        "get_pipeline_run_status",
        "retry_failed_sources",
      ]);

      const preview = await client.callTool({ name: "preview_pipeline_run", arguments: {
        operation: "trigger",
        sourceIds: fixture.enabledSources.map((source) => source.id),
      } });
      expect(preview.structuredContent).toMatchObject({ data: { ready: true, sourceCount: 2 } });

      const commandArguments = {
        idempotencyKey: "uat-manual-command-0001",
        reason: "Isolated UAT ingestion validation",
        sourceIds: fixture.enabledSources.map((source) => source.id),
      };
      const accepted = await client.callTool({ name: "trigger_ingestion_pipeline", arguments: commandArguments });
      const receipt = (accepted.structuredContent as any).data.receipt;
      expect(receipt).toMatchObject({ status: "accepted", sourceCount: 2, idempotentReplay: false });

      const delayed = await client.callTool({ name: "get_pipeline_run_status", arguments: { commandId: receipt.commandId } });
      expect(delayed.isError, JSON.stringify(delayed)).not.toBe(true);
      expect(delayed.structuredContent).toMatchObject({ data: { deliveryStatus: "pending", run: null } });

      const replay = await client.callTool({ name: "trigger_ingestion_pipeline", arguments: commandArguments });
      expect(replay.structuredContent).toMatchObject({ data: { receipt: {
        commandId: receipt.commandId,
        runId: receipt.runId,
        idempotentReplay: true,
      } } });

      repository.complete(receipt.commandId);
      const retry = await client.callTool({ name: "retry_failed_sources", arguments: {
        originalRunId: fixture.failedRun.runId,
        idempotencyKey: "uat-failed-retry-0001",
        reason: "Retry only the persisted failed UAT source",
      } });
      expect(retry.structuredContent).toMatchObject({ data: { receipt: { sourceCount: 1, originalRunId: fixture.failedRun.runId } } });
      expect([...repository.commands.values()].at(-1)?.sourceIds).toEqual([fixture.enabledSources[1].id]);

      const injection = await client.callTool({ name: "trigger_ingestion_pipeline", arguments: {
        ...commandArguments,
        sourceConfig: { url: "https://untrusted.invalid", selector: "*", publish: true },
      } });
      expect(injection.isError).toBe(true);
      const serialized = JSON.stringify(logs);
      for (const forbidden of [fixture.enabledSources[0].id, fixture.enabledSources[0].name, commandArguments.reason]) {
        expect(serialized).not.toContain(forbidden);
      }
    } finally {
      await client.close();
      await server.close();
    }
  });
});
