export type RateLimitDecision = {
  allowed: boolean;
  retryAfterSeconds: number;
};

type RateLimitState = {
  windowStartedAtMs: number;
  attempts: number;
  blockedUntilMs: number;
  lastSeenAtMs: number;
};

export class FixedWindowRateLimiter {
  private readonly states = new Map<string, RateLimitState>();

  constructor(
    private readonly maxAttempts: number,
    private readonly windowMs: number,
    private readonly blockMs: number,
    private readonly maxKeys = 4096,
    private readonly now: () => number = () => Date.now(),
  ) {
    if (![maxAttempts, windowMs, blockMs, maxKeys].every((value) => Number.isFinite(value) && value >= 1)) {
      throw new Error("FixedWindowRateLimiter limits must be positive finite numbers");
    }
  }

  consume(rawKey: string): RateLimitDecision {
    const key = String(rawKey || "unknown").trim() || "unknown";
    const nowMs = this.now();
    this.prune(nowMs);
    const existing = this.states.get(key);
    if (!existing && !this.makeCapacity(nowMs)) {
      const retryAt = Math.min(...[...this.states.values()].map((state) => state.blockedUntilMs));
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((retryAt - nowMs) / 1000)),
      };
    }
    const current = existing || {
      windowStartedAtMs: nowMs,
      attempts: 0,
      blockedUntilMs: 0,
      lastSeenAtMs: nowMs,
    };
    if (current.blockedUntilMs > nowMs) {
      current.lastSeenAtMs = nowMs;
      this.touch(key, current);
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((current.blockedUntilMs - nowMs) / 1000)) };
    }
    if (current.blockedUntilMs > 0 || nowMs - current.windowStartedAtMs >= this.windowMs) {
      current.windowStartedAtMs = nowMs;
      current.attempts = 0;
      current.blockedUntilMs = 0;
    }
    current.lastSeenAtMs = nowMs;
    current.attempts += 1;
    if (current.attempts > this.maxAttempts) {
      current.blockedUntilMs = nowMs + this.blockMs;
      this.touch(key, current);
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(this.blockMs / 1000)) };
    }
    this.touch(key, current);
    return { allowed: true, retryAfterSeconds: 0 };
  }

  private prune(nowMs: number): void {
    if (this.states.size < this.maxKeys) return;
    for (const [key, state] of this.states) {
      if (state.blockedUntilMs <= nowMs && nowMs - state.windowStartedAtMs >= this.windowMs) {
        this.states.delete(key);
      }
    }
  }

  private makeCapacity(nowMs: number): boolean {
    if (this.states.size < this.maxKeys) return true;
    let candidate: { key: string; lastSeenAtMs: number } | null = null;
    for (const [key, state] of this.states) {
      if (state.blockedUntilMs > nowMs) continue;
      if (!candidate || state.lastSeenAtMs < candidate.lastSeenAtMs) {
        candidate = { key, lastSeenAtMs: state.lastSeenAtMs };
      }
    }
    if (!candidate) return false;
    this.states.delete(candidate.key);
    return true;
  }

  private touch(key: string, state: RateLimitState): void {
    this.states.delete(key);
    this.states.set(key, state);
  }
}
