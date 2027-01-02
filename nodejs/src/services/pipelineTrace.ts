const PIPELINE_STAGES = ["ingestion", "normalization", "enrichment", "dedup", "post_generation", "turkish_news"] as const;

type JsonRecord = Record<string, any>;

function iso(value: unknown): string | null {
  if (value == null) return null;
  const parsed = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function objectId(value: unknown): string | null {
  if (value == null) return null;
  return String((value as JsonRecord)?._id ?? value);
}

function payloadOf(log: JsonRecord): JsonRecord {
  const value = log.payload ?? log.payloadJson;
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function stageStatus(logs: JsonRecord[], runStatus: string): "pending" | "completed" | "attention" | "failed" | "skipped" {
  if (!logs.length) return runStatus === "running" ? "pending" : "skipped";
  if (logs.some((log) => String(log.level || "").toLowerCase() === "error")) return "failed";
  if (logs.some((log) => ["warning", "warn"].includes(String(log.level || "").toLowerCase()))) return "attention";
  const skipped = logs.every((log) => {
    const payload = payloadOf(log);
    return Boolean(payload.skipReason || payload.reason) || /\bskipped\b/i.test(String(log.message || ""));
  });
  return skipped ? "skipped" : "completed";
}

function safeAiRun(row: JsonRecord) {
  return {
    id: String(row.id ?? row._id ?? ""),
    taskId: String(row.taskId || ""),
    taskVersion: Number(row.taskVersion || 0),
    policyVersion: row.policyVersion == null ? null : Number(row.policyVersion),
    status: String(row.status || "unknown"),
    provider: row.provider == null ? null : String(row.provider),
    model: row.model == null ? null : String(row.model),
    correlationId: row.correlationId == null ? null : String(row.correlationId),
    traceId: row.traceId == null ? null : String(row.traceId),
    spanId: row.spanId == null ? null : String(row.spanId),
    durationMs: row.durationMs == null ? null : Number(row.durationMs),
    startedAt: iso(row.startedAt),
    finishedAt: iso(row.finishedAt),
  };
}

export function resolveWallClockDurationMs(run: JsonRecord): number | null {
  const toMs = (value: unknown): number => {
    if (value instanceof Date) return value.getTime();
    if (!value) return Number.NaN;
    return new Date(String(value)).getTime();
  };
  const startedMs = toMs(run.startedAt);
  const finishedMs = toMs(run.finishedAt);
  const wallClock = Number.isFinite(startedMs) && Number.isFinite(finishedMs)
    ? Math.max(0, finishedMs - startedMs)
    : null;
  const stored = run.durationMs == null ? null : Number(run.durationMs);
  if (wallClock != null && (stored == null || !Number.isFinite(stored) || (stored === 0 && wallClock > 0))) {
    return wallClock;
  }
  return stored != null && Number.isFinite(stored) ? Math.max(0, stored) : wallClock;
}

export function buildPipelineTrace(args: {
  run: JsonRecord;
  logs: JsonRecord[];
  aiRuns?: JsonRecord[];
}, options?: { redact?: (value: unknown) => unknown }) {
  const redact = options?.redact ?? ((value: unknown) => value);
  const runId = String(args.run.id ?? args.run._id ?? "");
  const runStatus = String(args.run.status || "unknown");
  const logs = Array.isArray(args.logs) ? args.logs : [];

  const stages = PIPELINE_STAGES.map((stageId) => {
    const stageLogs = logs.filter((log) => String(log.step || "") === stageId);
    const perSourceLogs = stageLogs.filter((log) => log.sourceId != null);
    const summedSourceDurationMs = perSourceLogs.reduce((sum, log) => sum + Math.max(0, Number(log.durationMs || 0)), 0);
    const wallClockLog = stageId === "ingestion"
      ? stageLogs.find((log) => log.sourceId == null && /ingestion completed/i.test(String(log.message || "")))
      : null;
    const durationMs = wallClockLog && wallClockLog.durationMs != null
      ? Math.max(0, Number(wallClockLog.durationMs))
      : stageLogs.reduce((sum, log) => sum + Math.max(0, Number(log.durationMs || 0)), 0);
    return {
      id: stageId,
      status: stageStatus(stageLogs, runStatus),
      durationMs: durationMs || null,
      ...(stageId === "ingestion" ? { summedSourceDurationMs: summedSourceDurationMs || null } : {}),
      logCount: stageLogs.length,
      warningCount: stageLogs.filter((log) => ["warning", "warn"].includes(String(log.level || "").toLowerCase())).length,
      errorCount: stageLogs.filter((log) => String(log.level || "").toLowerCase() === "error").length,
      logs: stageLogs.slice(-100).map((log) => ({
        id: objectId(log._id),
        ts: iso(log.ts),
        level: String(log.level || ""),
        message: String(redact(log.message || "")),
        sourceId: objectId(log.sourceId),
        durationMs: log.durationMs == null ? null : Number(log.durationMs),
        traceId: log.traceId == null ? null : String(log.traceId),
        spanId: log.spanId == null ? null : String(log.spanId),
        evidence: redact(payloadOf(log)),
      })),
    };
  });

  const advisories = logs.flatMap((log) => {
    const advisory = payloadOf(log).scrapeAdvisory;
    if (!advisory || typeof advisory !== "object" || Array.isArray(advisory)) return [];
    return [{
      logId: objectId(log._id),
      sourceId: objectId(log.sourceId),
      ts: iso(log.ts),
      status: String(advisory.status || "unknown"),
      advisory: true,
      action: String(advisory.action || "manual_review"),
      diagnosis: String(redact(advisory.diagnosis || "")),
      confidence: Math.max(0, Math.min(1, Number(advisory.confidence || 0))),
      issueCodes: Array.isArray(advisory.issueCodes) ? advisory.issueCodes.map(String).slice(0, 12) : [],
      provider: advisory.provider == null ? null : String(advisory.provider),
      model: advisory.model == null ? null : String(advisory.model),
      durationMs: advisory.durationMs == null ? null : Number(advisory.durationMs),
    }];
  });

  const summary = args.run.summary && typeof args.run.summary === "object" ? args.run.summary : {};
  const sources = Array.isArray(summary.sources) ? summary.sources : [];
  const failure = summary.failure && typeof summary.failure === "object" && !Array.isArray(summary.failure)
    ? redact(summary.failure)
    : null;
  const error = summary.error ? String(redact(summary.error)) : null;
  return {
    run: {
      id: runId,
      trigger: String(args.run.trigger || "unknown"),
      status: runStatus,
      startedAt: iso(args.run.startedAt),
      finishedAt: iso(args.run.finishedAt),
      durationMs: resolveWallClockDurationMs(args.run),
      correlationId: String(args.run.correlationId || runId),
      traceId: args.run.traceId == null ? null : String(args.run.traceId),
      error,
      failure,
      counts: {
        ingested: Number(args.run.itemsIngested || 0),
        normalized: Number(args.run.itemsNormalized || 0),
        duplicates: Number(args.run.duplicatesCount || 0),
        selected: Number(args.run.selectedCount || 0),
        errors: Number(args.run.errorsCount || 0),
      },
    },
    stages,
    sources: redact(sources),
    advisories,
    aiRuns: (args.aiRuns || []).map(safeAiRun),
  };
}
