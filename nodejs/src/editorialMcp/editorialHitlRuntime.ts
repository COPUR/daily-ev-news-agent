import mongoose from "mongoose";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { env } from "../config/env.js";
import { MongoXApprovalRepository } from "../infrastructure/mongodb/xApprovalRepository.js";
import { MongooseXOAuthRepository } from "../infrastructure/mongodb/xOAuthRepository.js";
import { EditorialXPublishingAdapter } from "../infrastructure/x/editorialXPublishingAdapter.js";
import { XdkOAuthProvider } from "../infrastructure/x/xdkOAuthProvider.js";
import { XPostRewriteAgent } from "../services/newsPublishing/agent.js";
import { hydrateRuntimeSecretsFromDb } from "../services/runtimeAdmin.js";
import { XApprovalService } from "../services/xApproval/service.js";
import { XOAuthService } from "../services/xOAuth/service.js";
import { createEditorialHitlMcpServer } from "./editorialHitlMcp.js";

function editorialModel(): string {
  const value = String(process.env.EDITORIAL_MCP_MODEL || "qwen3.5:latest").trim();
  if (!/^[a-zA-Z0-9._:/-]{1,120}$/.test(value)) throw new Error("Editorial MCP model identifier is invalid.");
  return value;
}

export async function createEditorialHitlRuntime(): Promise<{
  service: XApprovalService;
  close: () => Promise<void>;
}> {
  const connectionUri = String(process.env.EDITORIAL_MCP_MONGODB_URI || env.MONGODB_URI).trim();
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
    throw new Error("MongoDB topology does not satisfy the editorial write policy.");
  }
  // Read/review tools remain available when the publishing vault is locked.
  // The publication preflight fails closed until the runtime key is available.
  await hydrateRuntimeSecretsFromDb(false, { log: false });

  const repository = new MongoXApprovalRepository(db);
  const agent = new XPostRewriteAgent({ localOnly: true, localModel: editorialModel() });
  const oauth = new XOAuthService(
    new MongooseXOAuthRepository(),
    new XdkOAuthProvider(),
    {
      config: () => ({
        clientId: String(env.TWITTER_OAUTH2_CLIENT_ID || ""),
        clientSecret: String(env.TWITTER_OAUTH2_CLIENT_SECRET || ""),
        redirectUri: String(env.TWITTER_OAUTH2_REDIRECT_URI || ""),
      }),
    },
  );
  const publishing = new EditorialXPublishingAdapter(oauth);
  return {
    service: new XApprovalService(repository, agent, undefined, publishing),
    close: async () => mongoose.disconnect(),
  };
}

export async function runEditorialHitlMcpServer(): Promise<void> {
  const runtime = await createEditorialHitlRuntime();
  const server = createEditorialHitlMcpServer(runtime.service);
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
