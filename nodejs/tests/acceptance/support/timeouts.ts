export const DEFAULT_BDD_STEP_TIMEOUT_MS = 90_000;
export const DEFAULT_BDD_SCENARIO_TIMEOUT_MS = 240_000;
export const DEFAULT_BDD_REQUEST_TIMEOUT_MS = 15_000;

export type BddTimeouts = {
  stepTimeoutMs: number;
  scenarioTimeoutMs: number;
  requestTimeoutMs: number;
};

function parseClampedMs(raw: string | undefined, fallback: number, minMs: number, maxMs: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(minMs, Math.min(Math.trunc(n), maxMs));
}

export function resolveBddTimeouts(env: Record<string, string | undefined> = process.env): BddTimeouts {
  return {
    stepTimeoutMs: parseClampedMs(env.DEN_BDD_STEP_TIMEOUT_MS, DEFAULT_BDD_STEP_TIMEOUT_MS, 1_000, 120_000),
    scenarioTimeoutMs: parseClampedMs(env.DEN_BDD_SCENARIO_TIMEOUT_MS, DEFAULT_BDD_SCENARIO_TIMEOUT_MS, 1_000, 600_000),
    requestTimeoutMs: parseClampedMs(env.DEN_BDD_REQUEST_TIMEOUT_MS, DEFAULT_BDD_REQUEST_TIMEOUT_MS, 100, 120_000),
  };
}

export function remainingScenarioMs(deadlineMs: number | null | undefined, nowMs = Date.now()): number | null {
  if (deadlineMs === null || deadlineMs === undefined) return null;
  const remaining = deadlineMs - nowMs;
  if (remaining <= 0) {
    throw new Error(`BDD scenario timeout exceeded by ${Math.abs(remaining)}ms`);
  }
  return remaining;
}

export async function fetchWithBddTimeout(
  url: string,
  init: RequestInit = {},
  options: {
    requestTimeoutMs?: number;
    scenarioDeadlineMs?: number | null;
    fetchFn?: typeof fetch;
  } = {},
): Promise<Response> {
  const defaultTimeout = options.requestTimeoutMs ?? DEFAULT_BDD_REQUEST_TIMEOUT_MS;
  const remaining = remainingScenarioMs(options.scenarioDeadlineMs);
  const timeoutMs = remaining === null ? defaultTimeout : Math.max(50, Math.min(defaultTimeout, remaining));
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = init.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;
  const caller = options.fetchFn || fetch;
  try {
    return await caller(url, { ...init, signal });
  } catch (err) {
    if (timeoutSignal.aborted) {
      throw new Error(`BDD HTTP request timed out after ${timeoutMs}ms: ${init.method || "GET"} ${url}`, { cause: err });
    }
    throw err;
  }
}
