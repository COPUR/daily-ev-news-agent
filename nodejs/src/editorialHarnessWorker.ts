import { connectToDatabase, disconnectFromDatabase } from "./infrastructure/mongodb/connection.js";
import {
  MongooseEditorialHarnessWorkQueue,
  RuntimeLeaseEditorialHarnessAdapter,
  startWorkerHealthServer,
} from "./infrastructure/editorialHarness/workerRuntime.js";
import { startInternalMetricsServer, stopInternalMetricsServer } from "./infrastructure/observability/internalMetricsServer.js";
import { createEditorialShadowRunner } from "./services/publishing/index.js";
import {
  EditorialHarnessWorker,
  editorialHarnessWorkerRuntimeConfig,
  validateEditorialHarnessWorkerConfig,
} from "./services/editorialHarness/index.js";

async function main(): Promise<void> {
  const config = editorialHarnessWorkerRuntimeConfig();
  validateEditorialHarnessWorkerConfig(config);

  await connectToDatabase();
  await startInternalMetricsServer();

  const shadowRunner = createEditorialShadowRunner();
  const worker = new EditorialHarnessWorker(
    shadowRunner,
    new MongooseEditorialHarnessWorkQueue(),
    new RuntimeLeaseEditorialHarnessAdapter(),
    editorialHarnessWorkerRuntimeConfig,
  );

  const healthServer = await startWorkerHealthServer({
    host: config.healthHost,
    port: config.healthPort,
    getHealth: () => worker.getHealthSnapshot(),
  });

  await worker.start();
  console.log(JSON.stringify({
    domain: "editorial_harness_worker",
    msg: "editorial_harness_worker_started",
    workerId: config.workerId,
    healthHost: healthServer.host,
    healthPort: healthServer.port,
    enabled: config.enabled,
  }));

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(JSON.stringify({
      domain: "editorial_harness_worker",
      msg: "editorial_harness_worker_stopping",
      signal,
      workerId: config.workerId,
    }));
    try {
      await worker.stop();
      await healthServer.close();
      await stopInternalMetricsServer();
      await disconnectFromDatabase();
    } finally {
      process.exit(0);
    }
  };

  process.once("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
  process.once("SIGINT", () => {
    void shutdown("SIGINT");
  });
}

void main().catch((error) => {
  console.error(JSON.stringify({
    domain: "editorial_harness_worker",
    msg: "editorial_harness_worker_fatal",
    error: error instanceof Error ? error.message : String(error),
  }));
  process.exit(1);
});
