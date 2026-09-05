export const LLM_HTTP_RATE_WINDOW_MS = 60_000;
export const LLM_HTTP_MAX_INVOCATIONS_PER_WINDOW = 12;
export const LLM_HTTP_MAX_CONCURRENT_PER_PRINCIPAL = 1;
export const LLM_HTTP_MAX_CONCURRENT_GLOBAL = 4;
export const LLM_HTTP_MAX_PRINCIPALS = 4_096;

type PrincipalState = {
  windowStartedAtMs: number;
  invocationCount: number;
  active: number;
  lastSeenAtMs: number;
};

export class LlmInvocationLimitError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly retryAfterSeconds: number;

  constructor(statusCode: number, code: string, message: string, retryAfterSeconds: number) {
    super(message);
    this.name = "LlmInvocationLimitError";
    this.statusCode = statusCode;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export class LlmHttpInvocationGuard {
  private readonly principals = new Map<string, PrincipalState>();
  private activeGlobal = 0;

  constructor(
    private readonly now: () => number = () => Date.now(),
    private readonly maxPerWindow = LLM_HTTP_MAX_INVOCATIONS_PER_WINDOW,
    private readonly windowMs = LLM_HTTP_RATE_WINDOW_MS,
    private readonly maxConcurrentPerPrincipal = LLM_HTTP_MAX_CONCURRENT_PER_PRINCIPAL,
    private readonly maxConcurrentGlobal = LLM_HTTP_MAX_CONCURRENT_GLOBAL,
    private readonly maxPrincipals = LLM_HTTP_MAX_PRINCIPALS,
  ) {
    if ([maxPerWindow, windowMs, maxConcurrentPerPrincipal, maxConcurrentGlobal, maxPrincipals]
      .some((value) => !Number.isInteger(value) || value < 1)) {
      throw new Error("LLM invocation guard limits must be positive integers");
    }
  }

  async run<T>(rawPrincipal: string, operation: () => Promise<T>): Promise<T> {
    const principal = String(rawPrincipal || "unknown").trim() || "unknown";
    const admitted = this.admit(principal);
    try {
      return await operation();
    } finally {
      admitted.release();
    }
  }

  private admit(principal: string): { release(): void } {
    const nowMs = this.now();
    this.prune(nowMs);
    let state = this.principals.get(principal);
    if (!state) {
      if (this.principals.size >= this.maxPrincipals) {
        throw new LlmInvocationLimitError(
          503,
          "llm_principal_capacity_exhausted",
          "LLM admission capacity is temporarily exhausted",
          Math.max(1, Math.ceil(this.windowMs / 1000)),
        );
      }
      state = { windowStartedAtMs: nowMs, invocationCount: 0, active: 0, lastSeenAtMs: nowMs };
      this.principals.set(principal, state);
    }
    if (nowMs - state.windowStartedAtMs >= this.windowMs && state.active === 0) {
      state.windowStartedAtMs = nowMs;
      state.invocationCount = 0;
    }
    state.lastSeenAtMs = nowMs;
    if (state.active >= this.maxConcurrentPerPrincipal) {
      throw new LlmInvocationLimitError(
        429,
        "llm_principal_concurrency_exhausted",
        "An LLM request is already running for this principal",
        1,
      );
    }
    if (this.activeGlobal >= this.maxConcurrentGlobal) {
      throw new LlmInvocationLimitError(
        503,
        "llm_global_concurrency_exhausted",
        "LLM service concurrency is temporarily exhausted",
        1,
      );
    }
    if (state.invocationCount >= this.maxPerWindow) {
      throw new LlmInvocationLimitError(
        429,
        "llm_rate_limited",
        "LLM request rate limit exceeded",
        Math.max(1, Math.ceil((state.windowStartedAtMs + this.windowMs - nowMs) / 1000)),
      );
    }

    state.invocationCount += 1;
    state.active += 1;
    this.activeGlobal += 1;
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        state!.active = Math.max(0, state!.active - 1);
        state!.lastSeenAtMs = this.now();
        this.activeGlobal = Math.max(0, this.activeGlobal - 1);
      },
    };
  }

  private prune(nowMs: number) {
    for (const [principal, state] of this.principals.entries()) {
      if (state.active === 0 && nowMs - state.windowStartedAtMs >= this.windowMs) {
        this.principals.delete(principal);
      }
    }
  }
}
