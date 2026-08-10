import { MongoClient } from "mongodb";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { env } from "../config/env.js";
import { MongoBusinessIntelligenceReadRepository } from "../infrastructure/mongodb/businessIntelligenceReadRepository.js";
import { BusinessIntelligenceQueryService } from "../services/businessIntelligence/service.js";
import { createBusinessIntelligenceMcpServer } from "./businessIntelligenceMcp.js";

async function connectReadOnlyMongo(): Promise<MongoClient> {
  const connectionUri = String(process.env.BUSINESS_MCP_MONGODB_URI || env.MONGODB_URI).trim();
  const client = new MongoClient(connectionUri, {
    maxPoolSize: Math.min(10, env.MONGODB_MAX_POOL_SIZE),
    minPoolSize: 0,
    serverSelectionTimeoutMS: Math.min(15_000, env.MONGODB_SERVER_SELECTION_TIMEOUT_MS),
    socketTimeoutMS: Math.min(25_000, env.MONGODB_SOCKET_TIMEOUT_MS),
    maxIdleTimeMS: env.MONGODB_MAX_IDLE_TIME_MS,
    retryWrites: false,
    family: 4,
  });
  await client.connect();
  const hello = await client.db().admin().command({ hello: 1 });
  const supportedTopology = Boolean(hello?.setName) || hello?.msg === "isdbgrid";
  if (env.MONGODB_REQUIRE_REPLICA_SET && !supportedTopology) {
    await client.close();
    throw new Error("MongoDB topology does not satisfy the application read-authority policy.");
  }
  return client;
}

export async function runBusinessIntelligenceMcpServer(): Promise<void> {
  const mongoClient = await connectReadOnlyMongo();
  const repository = new MongoBusinessIntelligenceReadRepository(mongoClient.db());
  const service = new BusinessIntelligenceQueryService(repository);
  const server = createBusinessIntelligenceMcpServer(service);
  const transport = new StdioServerTransport();
  let shuttingDown = false;

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await server.close().catch(() => undefined);
    await mongoClient.close().catch(() => undefined);
  };

  process.once("SIGINT", () => void shutdown().finally(() => process.exit(0)));
  process.once("SIGTERM", () => void shutdown().finally(() => process.exit(0)));
  process.stdin.once("end", () => void shutdown());
  await server.connect(transport);
}
