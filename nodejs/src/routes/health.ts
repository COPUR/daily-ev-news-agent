import { Router } from "express";
import { env } from "../config/env.js";
import { healthApplicationService, type HealthApplicationService } from "../services/health/index.js";

export function isExternalHealthProbeRequested(rawValue: unknown): boolean {
  return ["1", "true", "yes", "on"].includes(String(rawValue ?? "false").trim().toLowerCase());
}

type ReadinessDependencies = {
  pingDatabase?: () => Promise<{ writablePrimary: boolean }>;
  checkOutbox?: () => Promise<boolean>;
  outboxRequired?: boolean;
  timeoutMs?: number;
  cacheTtlMs?: number;
  service?: Pick<HealthApplicationService, "pingDatabase" | "checkOutboxReadiness">;
};

type OperationalHealthDependencies = {
  service?: Pick<HealthApplicationService, "getVerboseHealthReport">;
};

async function withinReadinessDeadline<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("readiness_deadline_exceeded")), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function createLivenessHealthRouter(dependencies: ReadinessDependencies = {}) {
  const router = Router();
  const timeoutMs = Math.max(100, Math.min(dependencies.timeoutMs ?? 2_000, 10_000));
  const cacheTtlMs = Math.max(0, Math.min(dependencies.cacheTtlMs ?? 1_000, 5_000));
  const outboxRequired = dependencies.outboxRequired
    ?? (env.EVENT_OUTBOX_ENABLED && env.EVENT_OUTBOX_DISPATCHER_ENABLED);
  const resolveService = () => dependencies.service ?? healthApplicationService();
  const databaseProbe = dependencies.pingDatabase ?? (() => resolveService().pingDatabase());
  const outboxProbe = dependencies.checkOutbox ?? (() => resolveService().checkOutboxReadiness());
  let probeInFlight: Promise<boolean> | null = null;
  let cachedProbe: { ready: boolean; completedAt: number } | null = null;

  const runSharedReadinessProbe = (): Promise<boolean> => {
    const now = Date.now();
    if (cacheTtlMs > 0 && cachedProbe && now - cachedProbe.completedAt <= cacheTtlMs) {
      return Promise.resolve(cachedProbe.ready);
    }
    if (probeInFlight) return probeInFlight;

    // Defer invocation so even a synchronous adapter/configuration failure is
    // captured by the shared promise instead of starting a fresh database probe
    // for every concurrent request.
    const probe = Promise.allSettled([
      Promise.resolve().then(databaseProbe).then((result) => result.writablePrimary === true),
      outboxRequired ? Promise.resolve().then(outboxProbe) : Promise.resolve(true),
    ])
      .then(([databaseResult, outboxResult]) => (
        databaseResult.status === "fulfilled"
        && databaseResult.value
        && outboxResult.status === "fulfilled"
        && outboxResult.value
      ));
    probeInFlight = probe;
    void probe.then((ready) => {
      cachedProbe = { ready, completedAt: Date.now() };
    }).finally(() => {
      if (probeInFlight === probe) probeInFlight = null;
    });
    return probe;
  };

  router.get("/health", (_, reply) => {
    reply.setHeader("Cache-Control", "no-store");
    reply.json({ status: "ok" });
  });
  router.get("/ready", async (_, reply) => {
    reply.setHeader("Cache-Control", "no-store");
    let ready = false;
    try {
      ready = await withinReadinessDeadline(runSharedReadinessProbe(), timeoutMs);
    } catch {
      ready = false;
    }
    reply.status(ready ? 200 : 503).json({ status: ready ? "ready" : "unavailable" });
  });

  return router;
}

export function createOperationalHealthRouter(dependencies: OperationalHealthDependencies = {}) {
  const router = Router();
  const resolveService = () => dependencies.service ?? healthApplicationService();

  router.get("/health/verbose", async (request, reply) => {
    reply.setHeader("Cache-Control", "no-store");
    const probe = isExternalHealthProbeRequested(request.query.probe);
    const requestedTimeoutMs = Number(request.query.timeoutMs ?? 5000);
    const timeoutMs = Number.isFinite(requestedTimeoutMs)
      ? Math.max(1000, Math.min(Math.floor(requestedTimeoutMs), 10_000))
      : 5000;
    reply.json(await resolveService().getVerboseHealthReport({ probe, timeoutMs }));
  });

  return router;
}
