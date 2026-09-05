import http from "node:http";
import express, { type Express } from "express";
import { env } from "../../config/env.js";
import { createMetricsRouter } from "./metrics.js";

export type InternalMetricsServerConfig = {
  enabled: boolean;
  host: string;
  port: number;
};

let server: http.Server | null = null;

/**
 * Deliberately minimal, unauthenticated scrape application. It is hosted on a
 * dedicated listener so the main API keeps its OAuth + DPoP boundary. Production
 * access to this listener is constrained by the Kubernetes Service and
 * NetworkPolicy to the approved monitoring namespace.
 */
export function createInternalMetricsApp(): Express {
  const app = express();
  app.disable("x-powered-by");
  app.use((_request, reply, next) => {
    reply.setHeader("X-Content-Type-Options", "nosniff");
    reply.setHeader("Cache-Control", "no-store");
    next();
  });
  app.use(createMetricsRouter());
  return app;
}

export async function startInternalMetricsServer(
  config: InternalMetricsServerConfig = {
    enabled: env.INTERNAL_METRICS_ENABLED,
    host: env.INTERNAL_METRICS_HOST,
    port: env.INTERNAL_METRICS_PORT,
  },
): Promise<{ enabled: boolean; host: string; port: number }> {
  if (!config.enabled) return config;
  if (server) return config;

  const app = createInternalMetricsApp();
  await new Promise<void>((resolve, reject) => {
    const instance = http.createServer(app);
    instance.once("error", reject);
    instance.listen(config.port, config.host, () => {
      instance.off("error", reject);
      server = instance;
      resolve();
    });
  });
  return config;
}

export async function stopInternalMetricsServer(): Promise<void> {
  const activeServer = server;
  server = null;
  if (!activeServer) return;
  await new Promise<void>((resolve, reject) => {
    activeServer.close((error) => error ? reject(error) : resolve());
  });
}
