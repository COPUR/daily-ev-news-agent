export interface RateLimiterOptions {
  maxRequestsPerMinute: number;
  minDelayMs: number;
  nowMs?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface RetryPolicyOptions {
  maxRetries: number;
  baseBackoffMs: number;
  maxBackoffMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

export class PoliteRateLimiter {
  private readonly maxRequestsPerMinute: number;
  private readonly minDelayMs: number;
  private readonly nowMs: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private lastRequestMs: number | null = null;
  private readonly windowTimestamps: number[] = [];

  constructor(options: RateLimiterOptions) {
    this.maxRequestsPerMinute = Math.max(1, Math.trunc(options.maxRequestsPerMinute));
    this.minDelayMs = Math.max(0, Math.trunc(options.minDelayMs));
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.sleep = options.sleep ?? defaultSleep;
  }

  async waitTurn(): Promise<void> {
    let now = this.nowMs();

    if (this.lastRequestMs !== null && this.minDelayMs > 0) {
      const elapsed = now - this.lastRequestMs;
      if (elapsed < this.minDelayMs) {
        const waitMs = this.minDelayMs - elapsed;
        await this.sleep(waitMs);
        now = this.nowMs();
      }
    }

    const windowStart = now - 60_000;
    while (this.windowTimestamps.length > 0 && this.windowTimestamps[0]! <= windowStart) {
      this.windowTimestamps.shift();
    }

    if (this.windowTimestamps.length >= this.maxRequestsPerMinute) {
      const oldest = this.windowTimestamps[0]!;
      const waitMs = Math.max(1, oldest + 60_000 - now);
      await this.sleep(waitMs);
      now = this.nowMs();
      const refreshedStart = now - 60_000;
      while (this.windowTimestamps.length > 0 && this.windowTimestamps[0]! <= refreshedStart) {
        this.windowTimestamps.shift();
      }
    }

    this.lastRequestMs = now;
    this.windowTimestamps.push(now);
  }
}

export function parseRetryAfterMs(headerValue: string | null, fallbackMs: number, maxMs: number): number {
  if (!headerValue) return Math.min(fallbackMs, maxMs);
  const seconds = Number(headerValue.trim());
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(Math.max(Math.round(seconds * 1_000), fallbackMs), maxMs);
  }
  return Math.min(fallbackMs, maxMs);
}

export async function withRateLimitedRetries<T>(
  limiter: PoliteRateLimiter,
  policy: RetryPolicyOptions,
  execute: () => Promise<Response>,
  onResponse: (response: Response) => Promise<T>,
): Promise<T> {
  const sleep = policy.sleep ?? defaultSleep;
  const maxBackoffMs = policy.maxBackoffMs ?? 30_000;
  let lastError: Error | undefined;

  for (let attempt = 0; attempt <= policy.maxRetries; attempt += 1) {
    await limiter.waitTurn();
    const response = await execute();
    if (response.ok) {
      return onResponse(response);
    }

    if (response.status === 429 || response.status === 503) {
      lastError = new Error(`Upstream rate limited HTTP ${response.status}`);
      if (attempt < policy.maxRetries) {
        const expMs = Math.min(policy.baseBackoffMs * 2 ** attempt, maxBackoffMs);
        const delayMs = parseRetryAfterMs(response.headers.get("retry-after"), expMs, maxBackoffMs);
        await sleep(delayMs);
        continue;
      }
    }

    throw new Error(`Asset source request failed with HTTP ${response.status}`);
  }

  throw lastError ?? new Error("Asset source request exhausted retries");
}
