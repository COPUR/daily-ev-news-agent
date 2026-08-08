export interface SourceHealthLog {
  runId?: string | null;
  ts?: Date | string | null;
  level: string;
  message: string;
  payload?: Record<string, unknown> | null;
}

export interface SourceHealthSummary {
  successCount: number;
  failedCount: number;
  skippedCount: number;
  warningCount: number;
  errorCount: number;
  signalAcceptedCount: number;
  signalRejectedCount: number;
  successRate: number | null;
  lastError: string | null;
}

function payloadOf(log: SourceHealthLog): Record<string, unknown> {
  return log.payload && typeof log.payload === "object" ? log.payload : {};
}

export function summarizeSourceHealthLogs(logs: SourceHealthLog[]): SourceHealthSummary {
  const attempts = new Map<string, {
    completed: boolean;
    success: boolean;
    failed: boolean;
    skipped: boolean;
    signalAcceptedCount: number;
    signalRejectedCount: number;
  }>();
  let warningCount = 0;
  let errorCount = 0;
  let lastError: string | null = null;

  logs.forEach((log, index) => {
    if (log.level === "warning") warningCount += 1;
    if (log.level === "error") {
      errorCount += 1;
      if (lastError === null) lastError = log.message;
    }

    const key = String(log.runId || `legacy:${index}`);
    const attempt = attempts.get(key) ?? {
      completed: false,
      success: false,
      failed: false,
      skipped: false,
      signalAcceptedCount: 0,
      signalRejectedCount: 0,
    };
    const payload = payloadOf(log);
    const outcome = String(payload.outcome || "").toLowerCase();
    const isCompletion =
      log.message.startsWith("Source ingested") ||
      log.message.startsWith("Source completed with errors") ||
      log.message.startsWith("Source skipped");

    if (log.level === "error") attempt.failed = true;
    if (isCompletion) {
      attempt.completed = true;
      attempt.skipped = log.message.startsWith("Source skipped") || outcome === "skipped";
      attempt.failed = attempt.failed || outcome === "failed" || outcome === "partial" || Number(payload.errorsCount || 0) > 0;
      attempt.success = !attempt.skipped && !attempt.failed && (outcome === "success" || log.message.startsWith("Source ingested"));
      attempt.signalAcceptedCount = Number(payload.signalAcceptedCount || 0);
      attempt.signalRejectedCount = Number(payload.signalRejectedCount || 0);
    }
    attempts.set(key, attempt);
  });

  let successCount = 0;
  let failedCount = 0;
  let skippedCount = 0;
  let signalAcceptedCount = 0;
  let signalRejectedCount = 0;
  for (const attempt of attempts.values()) {
    if (attempt.skipped) skippedCount += 1;
    else if (attempt.failed) failedCount += 1;
    else if (attempt.completed && attempt.success) successCount += 1;
    signalAcceptedCount += attempt.signalAcceptedCount;
    signalRejectedCount += attempt.signalRejectedCount;
  }

  const completedCount = successCount + failedCount;
  return {
    successCount,
    failedCount,
    skippedCount,
    warningCount,
    errorCount,
    signalAcceptedCount,
    signalRejectedCount,
    successRate: completedCount > 0 ? Number((successCount / completedCount).toFixed(4)) : null,
    lastError,
  };
}
