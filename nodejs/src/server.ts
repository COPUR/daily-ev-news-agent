import { shutdownTelemetry } from "./infrastructure/observability/instrumentation.js";
import http from "node:http";
import path from "node:path";
import { randomUUID } from "node:crypto";
import express from "express";
import cors from "cors";
import { env } from "./config/env.js";
import { assertProductionSecurityConfiguration } from "./security/runtimeSecurity.js";
import { logger } from "./utils/logger.js";
import { createApiRouter } from "./routes/api.js";
import { mountApiRouterWithRootCompatibility } from "./routes/apiMount.js";
import { connectToDatabase, disconnectFromDatabase } from "./infrastructure/mongodb/connection.js";
import { startScheduler, stopScheduler } from "./services/scheduler.js";
import { formatError } from "./utils/errors.js";
import { redactSensitive } from "./utils/redact.js";
import { recoverActiveRunsOnShutdown, recoverStalePipelineRuns } from "./services/pipeline.js";
import { hydrateRuntimeSecretsFromDb } from "./services/runtimeAdmin.js";
import { NEWS_SOURCE_CATALOG, NEWS_SOURCE_CATALOG_VERSION } from "./services/newsSources/catalog.js";
import { syncNewsSourceCatalog } from "./services/newsSources/sync.js";
import { mongoNewsSourceCatalogRepository } from "./infrastructure/mongodb/newsSourceCatalogAdapter.js";
import { startEventOutboxDispatcher, stopEventOutboxDispatcher } from "./services/eventing/outbox.js";
import {
  ensureCatalogGuards,
  startCatalogBrokerDispatcher,
  startCatalogProjectionDispatcher,
  stopCatalogBrokerDispatcher,
  stopCatalogProjectionDispatcher,
} from "./services/catalog/index.js";
import { observeHttpRequest } from "./infrastructure/observability/metrics.js";
import {
  startReliabilityMetrics,
  stopReliabilityMetrics,
} from "./infrastructure/observability/reliabilityCollector.js";
import {
  startInternalMetricsServer,
  stopInternalMetricsServer,
} from "./infrastructure/observability/internalMetricsServer.js";
import { createDashboardCanonicalOriginMiddleware } from "./infrastructure/http/dashboardCanonicalOrigin.js";
import { mountDashboardVendorAssets } from "./infrastructure/http/dashboardVendorAssets.js";
import { redactEpdkRequestQuery } from "./infrastructure/http/epdkRequestPrivacy.js";
import {
  startPipelineOperationsDispatcher,
  stopPipelineOperationsDispatcher,
} from "./services/pipelineOperations/runtime.js";
import {
  boundedHttpRequestId,
  isRoutineHealthProbePath,
  requiresNoStoreResponse,
  summarizeHttpRequestBodyForLog,
} from "./security/httpRequestPolicy.js";

function installRuntimeWarningFilters() {
  const originalEmitWarning = process.emitWarning.bind(process);
  process.emitWarning = ((warning: string | Error, ...args: unknown[]) => {
    const warningObj = typeof warning === "string" ? null : warning;
    const warningName = warningObj?.name || (typeof args[0] === "string" ? args[0] : "");
    const warningMessage = typeof warning === "string" ? warning : String(warningObj?.message || "");
    const warningStack = typeof warningObj?.stack === "string" ? warningObj.stack : "";
    const suppressKafkaTimeoutWarning = warningName === "TimeoutNegativeWarning"
      && (
        warningStack.includes("kafkajs/src/network/requestQueue")
        || warningMessage.toLowerCase().includes("negative number")
      );

    if (suppressKafkaTimeoutWarning) {
      logger.debug(
        { warning: warningName, message: warningMessage },
        "runtime_warning_suppressed",
      );
      return;
    }
    return (originalEmitWarning as (...innerArgs: unknown[]) => void)(warning, ...args);
  }) as typeof process.emitWarning;
}

installRuntimeWarningFilters();
assertProductionSecurityConfiguration(env);

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", env.APP_TRUST_PROXY_CIDRS.length > 0 ? env.APP_TRUST_PROXY_CIDRS : false);
const allowAllCorsOrigins = env.CORS_ALLOWED_ORIGINS.includes("*");
app.use(cors({
  origin(origin, callback) {
    if (allowAllCorsOrigins) return callback(null, true);
    if (!origin) return callback(null, true);
    if (env.CORS_ALLOWED_ORIGINS.includes(origin)) return callback(null, true);
    return callback(null, false);
  },
  credentials: true,
  allowedHeaders: [
    "Authorization",
    "DPoP",
    "X-Internal-Authorization",
    "Content-Type",
    "X-Request-Id",
    "X-Passkey-Origin",
    "X-Catalog-Actor-Id",
    "Idempotency-Key",
  ],
}));
app.use(express.json({ limit: "2mb" }));
app.use(express.urlencoded({ extended: true }));
app.use(observeHttpRequest);

app.use((request, reply, next) => {
  reply.setHeader("X-Content-Type-Options", "nosniff");
  reply.setHeader("X-Frame-Options", "DENY");
  reply.setHeader("Referrer-Policy", "no-referrer");
  reply.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=()");
  reply.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'; form-action 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self' blob:; connect-src 'self'",
  );
  if (env.NODE_ENV === "production") {
    reply.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  if (requiresNoStoreResponse(String(request.path || ""))) {
    reply.setHeader("Cache-Control", "no-store");
  }
  next();
});

function shouldLogHttpPath(pathname: string): boolean {
  if (!pathname) return false;
  if (pathname === "/") return false;
  if (pathname.startsWith("/dashboard/")) return false;
  if (/\/[^/]+\.(js|css|map|png|jpg|jpeg|svg|ico|woff|woff2)$/i.test(pathname)) return false;
  return true;
}

app.use((request, reply, next) => {
  const requestId = boundedHttpRequestId(request.headers["x-request-id"], randomUUID);
  reply.setHeader("x-request-id", requestId);

  const startedAt = Date.now();
  const pathOnly = String(request.path || request.originalUrl || "").split("?")[0];
  const shouldLog = shouldLogHttpPath(pathOnly);
  const routineHealthProbe = isRoutineHealthProbePath(pathOnly);
  const isOAuthCallback = pathOnly.endsWith("/oauth/x/callback");

  if (shouldLog && !routineHealthProbe && env.VERBOSE_LOGS) {
    logger.debug(
      {
        requestId,
        method: request.method,
        path: pathOnly,
        query: isOAuthCallback ? "[REDACTED]" : redactSensitive(redactEpdkRequestQuery(pathOnly, request.query)),
        body: summarizeHttpRequestBodyForLog(pathOnly, request.body),
      },
      "api_request_started",
    );
  }

  reply.on("finish", () => {
    if (!shouldLog) return;
    if (routineHealthProbe && reply.statusCode < 400) return;
    const durationMs = Date.now() - startedAt;
    const payload = {
      requestId,
      method: request.method,
      path: pathOnly,
      statusCode: reply.statusCode,
      durationMs,
      contentLength: Number(reply.getHeader("content-length") || 0),
      query: env.VERBOSE_LOGS
        ? isOAuthCallback ? "[REDACTED]" : redactSensitive(redactEpdkRequestQuery(pathOnly, request.query))
        : undefined,
    };

    if (reply.statusCode >= 500) {
      logger.error(payload, "api_request_completed");
    } else if (reply.statusCode >= 400) {
      logger.warn(payload, "api_request_completed");
    } else {
      logger.info(payload, "api_request_completed");
    }
  });

  next();
});

const staticRoot = path.resolve(process.cwd(), "public");
const apiRouter = createApiRouter();

if (env.SERVE_DASHBOARD_STATIC) {
  // WebAuthn credentials and sessionStorage are origin-bound. Keep local UI
  // traffic on localhost while allowing X to call its registered loopback URI.
  app.use(createDashboardCanonicalOriginMiddleware(env.HOST_PORT, env.PUBLIC_BASE_URL));
  // Expose one locked browser dependency by exact route; never mount node_modules.
  mountDashboardVendorAssets(app);
  // Serve dashboard/assets from both root and /api prefixes to support reverse-proxy pathing.
  app.use(express.static(staticRoot));
  app.use("/api", express.static(staticRoot));

  app.get("/", (_request, reply) => {
    reply.redirect("/dashboard/");
  });
  app.get("/api", (_request, reply) => {
    reply.redirect("/api/dashboard/");
  });
} else {
  app.get("/", (_request, reply) => {
    reply.json({
      status: "ok",
      detail: "UI is served by a separate SPA service.",
      apiBase: "/api",
    });
  });
}

// API is exposed on both / and /api to keep dashboard fetches working in proxied environments.
// The prefixed mount must run first so a one-use DPoP proof is not verified by
// the root compatibility router and then rejected as replay by the /api mount.
mountApiRouterWithRootCompatibility(app, apiRouter);

let server: http.Server | null = null;

function listenAsync() {
  return new Promise<void>((resolve, reject) => {
    const instance = app.listen(env.APP_PORT, env.APP_HOST, () => {
      server = instance;
      resolve();
    });
    instance.on("error", reject);
  });
}

async function bootstrap() {
  try {
    await connectToDatabase();
    await ensureCatalogGuards();
    if (env.NEWS_SOURCE_CATALOG_SYNC_ON_STARTUP) {
      const sourceCatalogSync = await syncNewsSourceCatalog({
        catalog: NEWS_SOURCE_CATALOG,
        repository: mongoNewsSourceCatalogRepository,
        preserveEnabled: true,
        disableDummySources: env.NEWS_SOURCE_DISABLE_DUMMY_SOURCES,
      });
      logger.info({ catalogVersion: NEWS_SOURCE_CATALOG_VERSION, ...sourceCatalogSync }, "news_source_catalog_synced");
    }
    const hydratedSecrets = await hydrateRuntimeSecretsFromDb();
    if (hydratedSecrets.loaded > 0 || hydratedSecrets.failed > 0) {
      logger.info(hydratedSecrets, "runtime_secret_bootstrap");
    }
    const recovered = await recoverStalePipelineRuns({ includeRecent: true });
    if (recovered.recovered > 0) {
      logger.warn(recovered, "stale_pipeline_runs_recovered");
    }
    startScheduler();
    if (env.EVENT_OUTBOX_ENABLED && !env.EVENT_OUTBOX_DISPATCHER_ENABLED) {
      const details = { environment: env.NODE_ENV, eventOutboxEnabled: env.EVENT_OUTBOX_ENABLED };
      if (env.NODE_ENV === "production") {
        logger.error(details, "event_outbox_dispatcher_disabled_production");
      } else {
        logger.warn(details, "event_outbox_dispatcher_disabled_development");
      }
    }
    const outboxDispatcherStatus = await startEventOutboxDispatcher();
    logger.info(outboxDispatcherStatus, "event_outbox_dispatcher_bootstrap");
    const pipelineOperationsStatus = startPipelineOperationsDispatcher({
      onError: () => logger.warn("pipeline_operations_dispatch_cycle_failed"),
    });
    logger.info(pipelineOperationsStatus, "pipeline_operations_dispatcher_bootstrap");
    const catalogProjectionStatus = startCatalogProjectionDispatcher();
    logger.info(catalogProjectionStatus, "catalog_projection_dispatcher_bootstrap");
    const catalogBrokerStatus = startCatalogBrokerDispatcher();
    logger.info(catalogBrokerStatus, "catalog_broker_dispatcher_bootstrap");
    await startReliabilityMetrics();
    const metricsListener = await startInternalMetricsServer();
    if (metricsListener.enabled) {
      logger.info({ host: metricsListener.host, port: metricsListener.port }, "internal_metrics_server_started");
    }

    await listenAsync();
    logger.info({ host: env.APP_HOST, port: env.APP_PORT }, "server_started");
  } catch (error) {
    logger.error({ error: formatError(error) }, "server_failed");
    await shutdownTelemetry();
    process.exit(1);
  }
}

async function shutdown() {
  await stopPipelineOperationsDispatcher();
  await stopCatalogProjectionDispatcher();
  await stopCatalogBrokerDispatcher();
  await stopEventOutboxDispatcher();
  await stopInternalMetricsServer();
  stopReliabilityMetrics();
  stopScheduler();
  if (server) {
    await new Promise<void>((resolve, reject) => {
      server?.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
    server = null;
  }
  await recoverActiveRunsOnShutdown();
  await disconnectFromDatabase();
  await shutdownTelemetry();
}

process.on("SIGINT", async () => {
  await shutdown();
  process.exit(0);
});
process.on("SIGTERM", async () => {
  await shutdown();
  process.exit(0);
});

await bootstrap();
