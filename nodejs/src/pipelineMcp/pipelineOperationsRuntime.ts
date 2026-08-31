import mongoose from "mongoose";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { env } from "../config/env.js";
import { MongoPipelineOperationsRepository } from "../infrastructure/mongodb/pipelineOperationsRepository.js";
import { internalAuthBoundary } from "../services/internalAuthBoundary.js";
import { PipelineOperationsService } from "../services/pipelineOperations/service.js";
import { PIPELINE_OPERATION_SCOPE } from "../services/pipelineOperations/types.js";
import { createPipelineOperationsMcpServer } from "./pipelineOperationsMcp.js";

export async function createPipelineOperationsRuntime() {
  const operatorToken = String(process.env.PIPELINE_MCP_OPERATOR_TOKEN || "").trim();
  if (!operatorToken) throw new Error("PIPELINE_MCP_OPERATOR_TOKEN is required.");
  const connectionUri = String(process.env.PIPELINE_MCP_MONGODB_URI || env.MONGODB_URI).trim();
  await mongoose.connect(connectionUri, {
    maxPoolSize: Math.min(10, env.MONGODB_MAX_POOL_SIZE),
    minPoolSize: 0,
    serverSelectionTimeoutMS: Math.min(15_000, env.MONGODB_SERVER_SELECTION_TIMEOUT_MS),
    socketTimeoutMS: Math.min(25_000, env.MONGODB_SOCKET_TIMEOUT_MS),
    maxIdleTimeMS: env.MONGODB_MAX_IDLE_TIME_MS,
    retryWrites: true,
    family: 4,
  });
  const db = mongoose.connection.db;
  if (!db) throw new Error("MongoDB connection has no database handle.");
  const hello = await db.admin().command({ hello: 1 });
  if (env.MONGODB_REQUIRE_REPLICA_SET && !hello?.setName && hello?.msg !== "isdbgrid") {
    await mongoose.disconnect();
    throw new Error("MongoDB topology does not satisfy the transactional pipeline operations policy.");
  }

  const service = new PipelineOperationsService(new MongoPipelineOperationsRepository());
  const authorizer = {
    async authorize() {
      const context = await internalAuthBoundary().authorizeBearerToken(operatorToken);
      return {
        actorId: context.username,
        clientId: "daily_ev_pipeline_ops:local_stdio",
        scopes: [PIPELINE_OPERATION_SCOPE],
        tokenId: context.jti,
        expiresAt: context.expiresAt,
      };
    },
  };
  return { service, authorizer, close: async () => mongoose.disconnect() };
}

export async function runPipelineOperationsMcpServer(): Promise<void> {
  const runtime = await createPipelineOperationsRuntime();
  const server = createPipelineOperationsMcpServer(runtime.service, runtime.authorizer);
  const transport = new StdioServerTransport();
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await server.close().catch(() => undefined);
    await runtime.close().catch(() => undefined);
  };
  process.once("SIGINT", () => void shutdown().finally(() => process.exit(0)));
  process.once("SIGTERM", () => void shutdown().finally(() => process.exit(0)));
  process.stdin.once("end", () => void shutdown());
  await server.connect(transport);
}
