import { createHash, createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

type MockRepository = {
  replaceActiveToken: ReturnType<typeof vi.fn>;
  matchActiveTokenAndTouch: ReturnType<typeof vi.fn>;
  revokeActiveToken: ReturnType<typeof vi.fn>;
};

type AttemptState = {
  windowStartMs: number;
  requestCount: number;
  blockUntilMs: number;
  failedAttempts: number;
  lockUntilMs: number;
};

function createAttemptRepository(states = new Map<string, AttemptState>()) {
  function stateFor(scopeId: string, nowMs: number) {
    const state = states.get(scopeId) || {
      windowStartMs: nowMs,
      requestCount: 0,
      blockUntilMs: 0,
      failedAttempts: 0,
      lockUntilMs: 0,
    };
    states.set(scopeId, state);
    return state;
  }

  function consumeScope(scopeId: string, input: any) {
    const nowMs = input.now.getTime();
    const state = stateFor(scopeId, nowMs);
    if (state.blockUntilMs <= nowMs) {
      if (nowMs - state.windowStartMs >= input.windowMs) {
        state.windowStartMs = nowMs;
        state.requestCount = 0;
        state.blockUntilMs = 0;
      }
      state.requestCount += 1;
      if (state.requestCount > input.maxRequests) state.blockUntilMs = nowMs + input.blockMs;
    }
    return {
      rateLimited: state.blockUntilMs > nowMs,
      rateRetryAfterMs: Math.max(0, state.blockUntilMs - nowMs),
      lockRemainingMs: Math.max(0, state.lockUntilMs - nowMs),
    };
  }

  function failScope(scopeId: string, input: any) {
    const nowMs = input.now.getTime();
    const state = stateFor(scopeId, nowMs);
    if (state.lockUntilMs <= nowMs) {
      state.failedAttempts += 1;
      if (state.failedAttempts >= input.maxFailedAttempts) {
        state.failedAttempts = 0;
        state.lockUntilMs = nowMs + input.lockoutMs;
      }
    }
    const lockRemainingMs = Math.max(0, state.lockUntilMs - nowMs);
    return {
      failedAttempts: lockRemainingMs > 0 ? input.maxFailedAttempts : state.failedAttempts,
      lockApplied: lockRemainingMs > 0,
      lockRemainingMs,
    };
  }

  return {
    states,
    consumeRequest: vi.fn(async (input: any) => {
      const account = consumeScope(input.scopes.account.id, input);
      const accountSource = consumeScope(input.scopes.accountSource.id, input);
      return {
        account,
        accountSource,
        rateLimited: account.rateLimited || accountSource.rateLimited,
        rateRetryAfterMs: Math.max(account.rateRetryAfterMs, accountSource.rateRetryAfterMs),
        lockRemainingMs: Math.max(account.lockRemainingMs, accountSource.lockRemainingMs),
        rateLimitedBy: account.rateLimited ? "account" : accountSource.rateLimited ? "account_source" : null,
        lockedBy: account.lockRemainingMs > 0 ? "account" : accountSource.lockRemainingMs > 0 ? "account_source" : null,
      };
    }),
    registerFailure: vi.fn(async (input: any) => {
      const account = failScope(input.scopes.account.id, input);
      const accountSource = failScope(input.scopes.accountSource.id, input);
      return {
        account,
        accountSource,
        failedAttempts: Math.max(account.failedAttempts, accountSource.failedAttempts),
        lockApplied: account.lockApplied || accountSource.lockApplied,
        lockRemainingMs: Math.max(account.lockRemainingMs, accountSource.lockRemainingMs),
        lockAppliedBy: account.lockApplied ? "account" : accountSource.lockApplied ? "account_source" : null,
      };
    }),
    clearSourceFailures: vi.fn(async (input: any) => {
      if (input.scope.kind !== "account_source") throw new Error("account scope cannot be cleared");
      const state = states.get(input.scope.id);
      if (!state) return;
      state.failedAttempts = 0;
      state.lockUntilMs = 0;
    }),
  };
}

type EnvOverrides = Record<string, string | undefined>;

function testJwtSecret(): string {
  const left = createHash("sha256").update("internal-auth-unit-tests-left").digest("hex");
  const right = createHash("sha256").update("internal-auth-unit-tests-right").digest("hex");
  return `${left}${right}`;
}

const ENV_KEYS = [
  "INTERNAL_AUTH_USERNAME",
  "INTERNAL_AUTH_PASSWORD",
  "INTERNAL_AUTH_PASSWORD_HASH",
  "INTERNAL_AUTH_JWT_SECRET",
  "INTERNAL_AUTH_TOKEN_TTL_SECONDS",
  "INTERNAL_AUTH_MAX_FAILED_ATTEMPTS",
  "INTERNAL_AUTH_LOCKOUT_SECONDS",
  "INTERNAL_AUTH_MIN_RESPONSE_MS",
  "INTERNAL_AUTH_RATE_LIMIT_WINDOW_SECONDS",
  "INTERNAL_AUTH_RATE_LIMIT_MAX_REQUESTS",
  "INTERNAL_AUTH_RATE_LIMIT_BLOCK_SECONDS",
  "INTERNAL_AUTH_REQUIRE_PRIVATE_NETWORK",
  "INTERNAL_AUTH_ISSUER",
  "INTERNAL_AUTH_AUDIENCE",
  "OAUTH2_DPOP_ENABLED",
  "SYSTEM_SECRETS_REQUIRE_INTERNAL_AUTH",
];

function applyEnv(overrides: EnvOverrides = {}) {
  for (const key of ENV_KEYS) {
    delete process.env[key];
  }
  const base: Record<string, string> = {
    INTERNAL_AUTH_USERNAME: "internal-admin",
    INTERNAL_AUTH_PASSWORD: "Passw0rd!123",
    INTERNAL_AUTH_JWT_SECRET: testJwtSecret(),
    INTERNAL_AUTH_TOKEN_TTL_SECONDS: "900",
    INTERNAL_AUTH_MAX_FAILED_ATTEMPTS: "3",
    INTERNAL_AUTH_LOCKOUT_SECONDS: "60",
    INTERNAL_AUTH_MIN_RESPONSE_MS: "0",
    INTERNAL_AUTH_RATE_LIMIT_WINDOW_SECONDS: "60",
    INTERNAL_AUTH_RATE_LIMIT_MAX_REQUESTS: "20",
    INTERNAL_AUTH_RATE_LIMIT_BLOCK_SECONDS: "300",
    INTERNAL_AUTH_REQUIRE_PRIVATE_NETWORK: "false",
    INTERNAL_AUTH_ISSUER: "daily-ev-news-agent.test",
    INTERNAL_AUTH_AUDIENCE: "internal-api-test",
    OAUTH2_DPOP_ENABLED: "false",
    SYSTEM_SECRETS_REQUIRE_INTERNAL_AUTH: "true",
  };
  for (const [key, value] of Object.entries(base)) {
    process.env[key] = value;
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function b64url(input: string) {
  return Buffer.from(input, "utf8").toString("base64url");
}

function signToken(
  payload: Record<string, unknown>,
  secret: string,
  header: Record<string, unknown> = { alg: "HS256", typ: "JWT" },
) {
  const headerPart = b64url(JSON.stringify(header));
  const payloadPart = b64url(JSON.stringify(payload));
  const signed = `${headerPart}.${payloadPart}`;
  const signature = createHmac("sha256", secret).update(signed).digest("base64url");
  return `${signed}.${signature}`;
}

function validPayload(overrides: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  return {
    sub: "internal-admin",
    jti: "jwt-id-1",
    iss: "daily-ev-news-agent.test",
    aud: "internal-api-test",
    iat: now - 10,
    exp: now + 900,
    ...overrides,
  };
}

async function loadModule(options?: {
  env?: EnvOverrides;
  repository?: Partial<MockRepository>;
  attemptRepository?: ReturnType<typeof createAttemptRepository>;
}) {
  applyEnv(options?.env || {});
  vi.resetModules();

  const repository: MockRepository = {
    replaceActiveToken: vi.fn(async () => undefined),
    matchActiveTokenAndTouch: vi.fn(async () => ({ kind: "miss", reason: "inactive" })),
    revokeActiveToken: vi.fn(async () => true),
  };
  Object.assign(repository, options?.repository || {});
  const attemptRepository = options?.attemptRepository || createAttemptRepository();

  const logger = {
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    trace: vi.fn(),
    silent: vi.fn(),
    child: vi.fn(() => logger),
  };

  vi.doMock("../src/utils/logger.js", () => ({ logger }));

  const imported = await import("../src/services/internalAuth.js");
  const service = new imported.InternalAuthApplicationService(repository, attemptRepository);
  const mod = {
    ...imported,
    authenticate: service.authenticate.bind(service),
    authenticatePasskeySubject: service.authenticatePasskeySubject.bind(service),
    authorizeBearerToken: service.authorizeBearerToken.bind(service),
    authorizeRequest: service.authorizeRequest.bind(service),
    logout: service.logout.bind(service),
    tokenSessionPolicy: service.tokenSessionPolicy.bind(service),
  };
  return { mod, service, repository, attemptRepository, logger };
}

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("internalAuth service unit coverage", () => {
  it("throws auth_unconfigured when username is missing", async () => {
    const { mod } = await loadModule({ env: { INTERNAL_AUTH_USERNAME: "" } });
    await expect(mod.authenticate("a", "b")).rejects.toMatchObject({ code: "auth_unconfigured", statusCode: 503 });
  });

  it("throws auth_unconfigured when jwt secret is short", async () => {
    const { mod } = await loadModule({ env: { INTERNAL_AUTH_JWT_SECRET: "short" } });
    await expect(mod.authenticate("a", "b")).rejects.toMatchObject({ code: "auth_unconfigured", statusCode: 503 });
  });

  it("throws auth_unconfigured when both password and hash are missing", async () => {
    const { mod } = await loadModule({
      env: {
        INTERNAL_AUTH_PASSWORD: "",
        INTERNAL_AUTH_PASSWORD_HASH: "",
      },
    });
    await expect(mod.authenticate("a", "b")).rejects.toMatchObject({ code: "auth_unconfigured", statusCode: 503 });
  });

  it("throws auth_unconfigured for unsupported password hash format", async () => {
    const { mod } = await loadModule({
      env: {
        INTERNAL_AUTH_PASSWORD: "",
        INTERNAL_AUTH_PASSWORD_HASH: "argon2$bad$format",
      },
    });
    await expect(mod.authenticate("internal-admin", "Passw0rd!123")).rejects.toMatchObject({
      code: "auth_unconfigured",
      statusCode: 503,
    });
  });

  it("returns auth_bad_request when credentials are missing", async () => {
    const { mod } = await loadModule();
    await expect(mod.authenticate("", "")).rejects.toMatchObject({ code: "auth_bad_request", statusCode: 400 });
    await expect(mod.authenticate("internal-admin", undefined as any)).rejects.toMatchObject({
      code: "auth_bad_request",
      statusCode: 400,
    });
  });

  it("clamps numeric auth policy values to safe bounds", async () => {
    const { mod } = await loadModule({
      env: {
        INTERNAL_AUTH_TOKEN_TTL_SECONDS: "999999",
        INTERNAL_AUTH_MAX_FAILED_ATTEMPTS: "0",
        INTERNAL_AUTH_LOCKOUT_SECONDS: "0",
        INTERNAL_AUTH_MIN_RESPONSE_MS: "-5",
        INTERNAL_AUTH_RATE_LIMIT_WINDOW_SECONDS: "0",
        INTERNAL_AUTH_RATE_LIMIT_MAX_REQUESTS: "0",
        INTERNAL_AUTH_RATE_LIMIT_BLOCK_SECONDS: "0",
      },
    });

    const ok = await mod.authenticate("internal-admin", "Passw0rd!123", { ip: "10.0.0.1", headers: {} } as any);
    expect(ok.expiresInSeconds).toBe(86_400);

    const policy = mod.tokenSessionPolicy();
    expect(policy.tokenTtlSeconds).toBe(86_400);
    expect(policy.maxFailedAttempts).toBe(1);
    expect(policy.lockoutSeconds).toBe(5);
    expect(policy.minResponseMs).toBe(0);
    expect(policy.rateLimitWindowSeconds).toBe(10);
    expect(policy.rateLimitMaxRequests).toBe(1);
    expect(policy.rateLimitBlockSeconds).toBe(10);
    expect(policy.jwtAlgorithm).toBe("HS256");
    expect(policy.singleActiveSessionPerUser).toBe(true);

    await expect(
      mod.authenticate("internal-admin", "wrong", { ip: "10.0.0.2", headers: {} } as any),
    ).rejects.toMatchObject({ code: "auth_rate_limited", statusCode: 429 });
  });

  it("locks authentication after repeated failures", async () => {
    const { mod, logger } = await loadModule({
      env: {
        INTERNAL_AUTH_MAX_FAILED_ATTEMPTS: "2",
        INTERNAL_AUTH_LOCKOUT_SECONDS: "120",
      },
    });

    await expect(mod.authenticate("internal-admin", "bad-pass-1")).rejects.toMatchObject({ code: "auth_invalid_credentials" });
    await expect(mod.authenticate("internal-admin", "bad-pass-2")).rejects.toMatchObject({ code: "auth_invalid_credentials" });
    await expect(mod.authenticate("internal-admin", "Passw0rd!123")).rejects.toMatchObject({ code: "auth_locked", statusCode: 429 });

    expect(logger.warn).toHaveBeenCalled();
  });

  it("authenticates with plaintext password and persists hashed token", async () => {
    const { mod, repository } = await loadModule();
    const result = await mod.authenticate("internal-admin", "Passw0rd!123");
    expect(result.tokenType).toBe("Bearer");
    expect(result.token.split(".").length).toBe(3);
    expect(repository.replaceActiveToken).toHaveBeenCalledTimes(1);
    expect(repository.replaceActiveToken).toHaveBeenCalledWith(
      expect.objectContaining({
        username: "internal-admin",
        jti: expect.any(String),
        tokenHash: expect.stringMatching(/^[a-f0-9]{64}$/),
        issuedAt: expect.any(Date),
        expiresAt: expect.any(Date),
      }),
      expect.any(Date),
    );
  });

  it("rejects public client IPs when private-network auth policy is enabled", async () => {
    const { mod } = await loadModule({ env: { INTERNAL_AUTH_REQUIRE_PRIVATE_NETWORK: "true" } });
    await expect(
      mod.authenticate("internal-admin", "Passw0rd!123", {
        ip: "8.8.8.8",
        headers: {
          "x-request-id": "req-public-ip-denied",
        },
      } as any),
    ).rejects.toMatchObject({
      code: "auth_forbidden_network",
      statusCode: 403,
    });
  });

  it("allows public client IPs when private-network auth policy is disabled", async () => {
    const { mod } = await loadModule({ env: { INTERNAL_AUTH_REQUIRE_PRIVATE_NETWORK: "false" } });
    const result = await mod.authenticate("internal-admin", "Passw0rd!123", {
      ip: "8.8.8.8",
      headers: {
        "x-request-id": "req-public-ip-allowed",
      },
    } as any);
    expect(result.token).toContain(".");
  });

  it("ignores spoofed forwarded addresses from an untrusted peer", async () => {
    const { mod } = await loadModule({ env: { INTERNAL_AUTH_REQUIRE_PRIVATE_NETWORK: "true" } });
    await expect(
      mod.authenticate("internal-admin", "Passw0rd!123", {
        ip: "8.8.8.8",
        headers: {
          "x-forwarded-for": "127.0.0.1",
          "x-request-id": "req-spoofed-forwarded-for",
        },
      } as any),
    ).rejects.toMatchObject({ code: "auth_forbidden_network", statusCode: 403 });
  });

  it("fails closed when private-network mode cannot verify a client address", async () => {
    const { mod } = await loadModule({ env: { INTERNAL_AUTH_REQUIRE_PRIVATE_NETWORK: "true" } });
    await expect(
      mod.authenticate("internal-admin", "Passw0rd!123", {
        headers: { "x-request-id": "req-unknown-network" },
      } as any),
    ).rejects.toMatchObject({ code: "auth_forbidden_network", statusCode: 403 });
  });

  it("rate limits repeated authentication requests from the same client IP", async () => {
    const { mod } = await loadModule({
      env: {
        INTERNAL_AUTH_REQUIRE_PRIVATE_NETWORK: "false",
        INTERNAL_AUTH_RATE_LIMIT_WINDOW_SECONDS: "60",
        INTERNAL_AUTH_RATE_LIMIT_MAX_REQUESTS: "2",
        INTERNAL_AUTH_RATE_LIMIT_BLOCK_SECONDS: "120",
      },
    });

    await expect(
      mod.authenticate("internal-admin", "wrong", {
        ip: "203.0.113.77", headers: { "x-request-id": "req-rate-1" },
      } as any),
    ).rejects.toMatchObject({ code: "auth_invalid_credentials", statusCode: 401 });

    await expect(
      mod.authenticate("internal-admin", "wrong", {
        ip: "203.0.113.77", headers: { "x-request-id": "req-rate-2" },
      } as any),
    ).rejects.toMatchObject({ code: "auth_invalid_credentials", statusCode: 401 });

    await expect(
      mod.authenticate("internal-admin", "wrong", {
        ip: "203.0.113.77", headers: { "x-request-id": "req-rate-3" },
      } as any),
    ).rejects.toMatchObject({ code: "auth_rate_limited", statusCode: 429 });

    await expect(
      mod.authenticate("internal-admin", "wrong", {
        ip: "203.0.113.77", headers: { "x-request-id": "req-rate-4" },
      } as any),
    ).rejects.toMatchObject({ code: "auth_rate_limited", statusCode: 429 });
  });

  it("enforces the account-wide request budget across rotating source IPs", async () => {
    const { mod, attemptRepository } = await loadModule({
      env: {
        INTERNAL_AUTH_REQUIRE_PRIVATE_NETWORK: "false",
        INTERNAL_AUTH_MAX_FAILED_ATTEMPTS: "50",
        INTERNAL_AUTH_RATE_LIMIT_WINDOW_SECONDS: "60",
        INTERNAL_AUTH_RATE_LIMIT_MAX_REQUESTS: "2",
        INTERNAL_AUTH_RATE_LIMIT_BLOCK_SECONDS: "120",
      },
    });

    await expect(mod.authenticate("internal-admin", "wrong-1", {
      ip: "198.51.100.71", headers: { "x-request-id": "rotating-rate-1" },
    } as any)).rejects.toMatchObject({ code: "auth_invalid_credentials", statusCode: 401 });
    await expect(mod.authenticate("internal-admin", "wrong-2", {
      ip: "198.51.100.72", headers: { "x-request-id": "rotating-rate-2" },
    } as any)).rejects.toMatchObject({ code: "auth_invalid_credentials", statusCode: 401 });
    await expect(mod.authenticate("internal-admin", "wrong-3", {
      ip: "198.51.100.73", headers: { "x-request-id": "rotating-rate-3" },
    } as any)).rejects.toMatchObject({ code: "auth_rate_limited", statusCode: 429 });

    const calls = attemptRepository.consumeRequest.mock.calls.map(([input]: any[]) => input.scopes);
    expect(new Set(calls.map((scopes: any) => scopes.account.id)).size).toBe(1);
    expect(new Set(calls.map((scopes: any) => scopes.accountSource.id)).size).toBeGreaterThan(1);
    expect(attemptRepository.registerFailure).toHaveBeenCalledTimes(2);
  });

  it("resets rate-limit counters after the configured window elapses", async () => {
    const { mod } = await loadModule({
      env: {
        INTERNAL_AUTH_REQUIRE_PRIVATE_NETWORK: "false",
        INTERNAL_AUTH_RATE_LIMIT_WINDOW_SECONDS: "10",
        INTERNAL_AUTH_RATE_LIMIT_MAX_REQUESTS: "1",
        INTERNAL_AUTH_RATE_LIMIT_BLOCK_SECONDS: "120",
      },
    });

    let nowMs = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    try {
      await expect(
        mod.authenticate("internal-admin", "wrong", {
          ip: "203.0.113.88", headers: { "x-request-id": "req-window-1" },
        } as any),
      ).rejects.toMatchObject({ code: "auth_invalid_credentials", statusCode: 401 });

      nowMs += 11_000;

      await expect(
        mod.authenticate("internal-admin", "wrong", {
          ip: "203.0.113.88", headers: { "x-request-id": "req-window-2" },
        } as any),
      ).rejects.toMatchObject({ code: "auth_invalid_credentials", statusCode: 401 });
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("logs unhandled errors from downstream auth dependencies", async () => {
    const { mod, logger } = await loadModule({
      env: { INTERNAL_AUTH_REQUIRE_PRIVATE_NETWORK: "false" },
      repository: {
        replaceActiveToken: vi.fn(async () => {
          throw new Error("db_write_failed");
        }),
      },
    });

    await expect(
      mod.authenticate("internal-admin", "Passw0rd!123", {
        ip: "203.0.113.91", headers: { "x-request-id": "req-db-fail" },
      } as any),
    ).rejects.toThrow("db_write_failed");

    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: "req-db-fail",
        clientIp: "203.0.113.91",
      }),
      "internal_auth_unhandled_error",
    );
  });

  it("persists only opaque account/source keys and gives attempt state a bounded TTL", async () => {
    const { mod, attemptRepository } = await loadModule({
      env: {
        INTERNAL_AUTH_REQUIRE_PRIVATE_NETWORK: "false",
      },
    });
    await mod.authenticate("internal-admin", "Passw0rd!123", {
      ip: "198.51.100.23", headers: { "x-request-id": "req-ttl" },
    } as any);

    expect(attemptRepository.consumeRequest).toHaveBeenCalledWith(expect.objectContaining({
      scopes: {
        account: {
          id: expect.stringMatching(/^[a-f0-9]{64}$/),
          kind: "account",
          accountKey: expect.stringMatching(/^[a-f0-9]{64}$/),
          sourceKey: expect.stringMatching(/^[a-f0-9]{64}$/),
          sourceBucket: null,
        },
        accountSource: {
          id: expect.stringMatching(/^[a-f0-9]{64}$/),
          kind: "account_source",
          accountKey: expect.stringMatching(/^[a-f0-9]{64}$/),
          sourceKey: expect.stringMatching(/^[a-f0-9]{64}$/),
          sourceBucket: expect.any(Number),
        },
      },
      expiresAt: expect.any(Date),
    }));
    const persisted = attemptRepository.consumeRequest.mock.calls[0][0];
    expect(JSON.stringify(persisted.scopes)).not.toContain("internal-admin");
    expect(JSON.stringify(persisted.scopes)).not.toContain("198.51.100.23");
    expect(persisted.scopes.accountSource.sourceBucket).toBeGreaterThanOrEqual(0);
    expect(persisted.scopes.accountSource.sourceBucket).toBeLessThan(64);
    expect(persisted.expiresAt.getTime() - persisted.now.getTime()).toBeLessThanOrEqual(90_060_000);
  });

  it("atomically locks the account across instances when failures rotate across source IPs", async () => {
    const sharedAttempts = createAttemptRepository();
    const common = {
      env: {
        INTERNAL_AUTH_REQUIRE_PRIVATE_NETWORK: "false",
        INTERNAL_AUTH_MAX_FAILED_ATTEMPTS: "3",
        INTERNAL_AUTH_LOCKOUT_SECONDS: "120",
      },
      attemptRepository: sharedAttempts,
    };
    const first = await loadModule(common);
    const second = await loadModule(common);
    const failures = await Promise.allSettled([
      first.mod.authenticate("internal-admin", "bad-1", {
        ip: "198.51.100.31", headers: { "x-request-id": "source-a" },
      } as any),
      second.mod.authenticate("internal-admin", "bad-2", {
        ip: "198.51.100.32", headers: { "x-request-id": "source-b" },
      } as any),
      first.mod.authenticate("internal-admin", "bad-3", {
        ip: "198.51.100.33", headers: { "x-request-id": "source-c" },
      } as any),
    ]);
    expect(failures).toHaveLength(3);
    for (const failure of failures) {
      expect(failure.status).toBe("rejected");
      if (failure.status === "rejected") {
        expect(failure.reason).toMatchObject({ code: "auth_invalid_credentials", statusCode: 401 });
      }
    }

    const consumedScopes = sharedAttempts.consumeRequest.mock.calls.map(([input]: any[]) => input.scopes);
    expect(new Set(consumedScopes.map((scopes: any) => scopes.account.id)).size).toBe(1);
    expect(new Set(consumedScopes.map((scopes: any) => scopes.accountSource.id)).size).toBeGreaterThan(1);

    await expect(second.mod.authenticate("internal-admin", "Passw0rd!123", {
      ip: "198.51.100.99", headers: { "x-request-id": "source-d" },
    } as any)).rejects.toMatchObject({ code: "auth_locked", statusCode: 429 });
  });

  it("clears only the successful source bucket while preserving the global failure budget", async () => {
    const sharedAttempts = createAttemptRepository();
    const { mod } = await loadModule({
      env: {
        INTERNAL_AUTH_REQUIRE_PRIVATE_NETWORK: "false",
        INTERNAL_AUTH_MAX_FAILED_ATTEMPTS: "4",
        INTERNAL_AUTH_LOCKOUT_SECONDS: "120",
      },
      attemptRepository: sharedAttempts,
    });
    const sourceA = { ip: "198.51.100.41", headers: { "x-request-id": "source-a" } } as any;
    const sourceB = { ip: "198.51.100.42", headers: { "x-request-id": "source-b" } } as any;

    await expect(mod.authenticate("internal-admin", "bad-a", sourceA))
      .rejects.toMatchObject({ code: "auth_invalid_credentials" });
    await expect(mod.authenticate("internal-admin", "bad-b", sourceB))
      .rejects.toMatchObject({ code: "auth_invalid_credentials" });
    await expect(mod.authenticate("internal-admin", "Passw0rd!123", sourceA))
      .resolves.toMatchObject({ tokenType: "Bearer" });

    const firstScopes = sharedAttempts.consumeRequest.mock.calls[0][0].scopes;
    expect(sharedAttempts.states.get(firstScopes.account.id)?.failedAttempts).toBe(2);
    expect(sharedAttempts.clearSourceFailures).toHaveBeenCalledTimes(1);
    expect(sharedAttempts.clearSourceFailures).toHaveBeenCalledWith(expect.objectContaining({
      scope: expect.objectContaining({ kind: "account_source" }),
    }));
  });

  it("maps arbitrary source IPs into at most 64 opaque persistence buckets", async () => {
    const sharedAttempts = createAttemptRepository();
    const { mod } = await loadModule({
      env: {
        INTERNAL_AUTH_REQUIRE_PRIVATE_NETWORK: "false",
        INTERNAL_AUTH_RATE_LIMIT_MAX_REQUESTS: "1000",
      },
      attemptRepository: sharedAttempts,
    });

    for (let index = 0; index < 128; index += 1) {
      await mod.authenticate("internal-admin", "Passw0rd!123", {
        ip: `198.18.${Math.floor(index / 256)}.${index % 256}`,
        headers: { "x-request-id": `bucket-${index}` },
      } as any);
    }

    const scopes = sharedAttempts.consumeRequest.mock.calls.map(([input]: any[]) => input.scopes);
    expect(new Set(scopes.map((value: any) => value.account.id)).size).toBe(1);
    expect(new Set(scopes.map((value: any) => value.accountSource.id)).size).toBeLessThanOrEqual(64);
    expect(scopes.every((value: any) => (
      value.accountSource.sourceBucket >= 0 && value.accountSource.sourceBucket < 64
    ))).toBe(true);
  });

  it("authenticates with sha256 hashed password", async () => {
    const salt = "mysalt";
    const hash = createHash("sha256").update(`${salt}:Passw0rd!123`).digest("hex");
    const { mod } = await loadModule({
      env: {
        INTERNAL_AUTH_PASSWORD: "",
        INTERNAL_AUTH_PASSWORD_HASH: `sha256$${salt}$${hash}`,
      },
    });
    const res = await mod.authenticate("internal-admin", "Passw0rd!123");
    expect(res.token).toContain(".");
  });

  it("authenticates with scrypt hashed password", async () => {
    const { mod } = await loadModule({ env: { INTERNAL_AUTH_PASSWORD: "" } });
    const passwordHash = mod.buildPasswordHash("Passw0rd!123");
    const { mod: reloaded } = await loadModule({
      env: {
        INTERNAL_AUTH_PASSWORD: "",
        INTERNAL_AUTH_PASSWORD_HASH: passwordHash,
      },
    });
    const res = await reloaded.authenticate("internal-admin", "Passw0rd!123");
    expect(res.token).toContain(".");
  });

  it("requires bearer token header", async () => {
    const { mod } = await loadModule();
    await expect(mod.authorizeRequest({ headers: {} } as any)).rejects.toMatchObject({
      code: "auth_required",
      statusCode: 401,
    });
  });

  it("keeps the OAuth DPoP token and internal session in separate headers", async () => {
    const { mod, repository } = await loadModule({ env: { OAUTH2_DPOP_ENABLED: "true" } });
    const request = { ip: "127.0.0.1", headers: { "x-request-id": "layered-auth" } } as any;
    const issued = await mod.authenticate("internal-admin", "Passw0rd!123", request);
    const payload = JSON.parse(Buffer.from(issued.token.split(".")[1], "base64url").toString("utf8"));
    vi.mocked(repository.matchActiveTokenAndTouch).mockResolvedValueOnce({
      kind: "matched",
      token: {
        username: "internal-admin",
        jti: payload.jti,
        issuedAt: new Date(payload.iat * 1000),
        expiresAt: new Date(payload.exp * 1000),
      },
    });

    await expect(mod.authorizeRequest({
      ip: "127.0.0.1",
      headers: {
        authorization: "DPoP oauth-access-token",
        dpop: "oauth-proof",
        "x-internal-authorization": `Bearer ${issued.token}`,
      },
    } as any)).resolves.toMatchObject({ username: "internal-admin", jti: payload.jti });

    await expect(mod.authorizeRequest({
      ip: "127.0.0.1",
      headers: { authorization: `Bearer ${issued.token}` },
    } as any)).rejects.toMatchObject({ code: "auth_required", statusCode: 401 });
  });

  it("rejects empty bearer token", async () => {
    const { mod } = await loadModule();
    await expect(mod.authorizeRequest({ headers: { authorization: "Bearer    " } } as any)).rejects.toMatchObject({
      code: "auth_required",
      statusCode: 401,
    });
  });

  it("rejects malformed jwt segments", async () => {
    const { mod } = await loadModule();
    await expect(mod.authorizeRequest({ headers: { authorization: "Bearer invalid" } } as any)).rejects.toMatchObject({
      code: "token_invalid",
      statusCode: 401,
    });
  });

  it("rejects signature mismatch", async () => {
    const { mod } = await loadModule();
    const token = signToken(validPayload(), "wrong-secret");
    await expect(mod.authorizeRequest({ headers: { authorization: `Bearer ${token}` } } as any)).rejects.toMatchObject({
      code: "token_invalid",
      statusCode: 401,
    });
  });

  it("rejects jwt header mismatch", async () => {
    const { mod } = await loadModule();
    const token = signToken(validPayload(), process.env.INTERNAL_AUTH_JWT_SECRET!, { alg: "HS512", typ: "JWT" });
    await expect(mod.authorizeRequest({ headers: { authorization: `Bearer ${token}` } } as any)).rejects.toMatchObject({
      code: "token_invalid",
      statusCode: 401,
    });
  });

  it("rejects malformed non-object jwt header and payload", async () => {
    const { mod } = await loadModule();
    const headerPart = b64url(JSON.stringify([]));
    const payloadPart = b64url(JSON.stringify([]));
    const signed = `${headerPart}.${payloadPart}`;
    const signature = createHmac("sha256", process.env.INTERNAL_AUTH_JWT_SECRET!).update(signed).digest("base64url");
    const token = `${signed}.${signature}`;
    await expect(mod.authorizeRequest({ headers: { authorization: `Bearer ${token}` } } as any)).rejects.toMatchObject({
      code: "token_invalid",
      statusCode: 401,
    });
  });

  it("rejects tokens with missing claims", async () => {
    const { mod } = await loadModule();
    const token = signToken({ iss: "daily-ev-news-agent.test" }, process.env.INTERNAL_AUTH_JWT_SECRET!);
    await expect(mod.authorizeRequest({ headers: { authorization: `Bearer ${token}` } } as any)).rejects.toMatchObject({
      code: "token_invalid",
      statusCode: 401,
    });
  });

  it("rejects tokens with non-numeric iat/exp", async () => {
    const { mod } = await loadModule();
    const token = signToken(
      validPayload({ iat: "soon", exp: "later" }),
      process.env.INTERNAL_AUTH_JWT_SECRET!,
    );
    await expect(mod.authorizeRequest({ headers: { authorization: `Bearer ${token}` } } as any)).rejects.toMatchObject({
      code: "token_invalid",
      statusCode: 401,
    });
  });

  it("rejects issuer and audience mismatches", async () => {
    const { mod } = await loadModule();
    const token = signToken(
      validPayload({ iss: "other-issuer", aud: "other-audience" }),
      process.env.INTERNAL_AUTH_JWT_SECRET!,
    );
    await expect(mod.authorizeRequest({ headers: { authorization: `Bearer ${token}` } } as any)).rejects.toMatchObject({
      code: "token_invalid",
      statusCode: 401,
    });
  });

  it("rejects future iat and expired exp", async () => {
    const { mod } = await loadModule();
    const tokenFuture = signToken(validPayload({ iat: Math.floor(Date.now() / 1000) + 5000 }), process.env.INTERNAL_AUTH_JWT_SECRET!);
    await expect(mod.authorizeRequest({ headers: { authorization: `Bearer ${tokenFuture}` } } as any)).rejects.toMatchObject({
      code: "token_invalid",
      statusCode: 401,
    });

    const tokenExpired = signToken(validPayload({ exp: Math.floor(Date.now() / 1000) - 1 }), process.env.INTERNAL_AUTH_JWT_SECRET!);
    await expect(mod.authorizeRequest({ headers: { authorization: `Bearer ${tokenExpired}` } } as any)).rejects.toMatchObject({
      code: "token_expired",
      statusCode: 401,
    });
  });

  it("rejects inactive token records", async () => {
    const { mod, repository } = await loadModule();
    const token = signToken(validPayload(), process.env.INTERNAL_AUTH_JWT_SECRET!);
    await expect(mod.authorizeRequest({ headers: { authorization: `Bearer ${token}` } } as any)).rejects.toMatchObject({
      code: "token_inactive",
    });
    expect(repository.matchActiveTokenAndTouch).toHaveBeenCalledWith(expect.objectContaining({
      jti: "jwt-id-1",
      username: "internal-admin",
      tokenHash: createHash("sha256").update(token).digest("hex"),
      now: expect.any(Date),
    }));
  });

  it("rejects subject mismatch and hash mismatch", async () => {
    const token = signToken(validPayload(), process.env.INTERNAL_AUTH_JWT_SECRET!);

    const { mod: subjectMismatch } = await loadModule({
      repository: {
        matchActiveTokenAndTouch: vi.fn(async () => ({ kind: "miss", reason: "subject_mismatch" })),
      },
    });
    await expect(subjectMismatch.authorizeRequest({ headers: { authorization: `Bearer ${token}` } } as any)).rejects.toMatchObject({
      code: "token_invalid",
    });

    const { mod: hashMismatch } = await loadModule({
      repository: {
        matchActiveTokenAndTouch: vi.fn(async () => ({ kind: "miss", reason: "hash_mismatch" })),
      },
    });
    await expect(hashMismatch.authorizeRequest({ headers: { authorization: `Bearer ${token}` } } as any)).rejects.toMatchObject({
      code: "token_invalid",
    });
  });

  it("marks expired db records and rejects token", async () => {
    const token = signToken(validPayload(), process.env.INTERNAL_AUTH_JWT_SECRET!);
    const { mod, repository } = await loadModule({
      repository: {
        matchActiveTokenAndTouch: vi.fn(async () => ({ kind: "miss", reason: "expired" })),
      },
    });
    await expect(mod.authorizeRequest({ headers: { authorization: `Bearer ${token}` } } as any)).rejects.toMatchObject({
      code: "token_expired",
    });
    expect(repository.matchActiveTokenAndTouch).toHaveBeenCalledTimes(1);
  });

  it("authorizes valid token and updates lastUsedAt", async () => {
    const token = signToken(validPayload(), process.env.INTERNAL_AUTH_JWT_SECRET!);
    const now = new Date();
    const record = {
      username: "internal-admin",
      jti: "jwt-id-1",
      issuedAt: now,
      expiresAt: new Date(Date.now() + 60_000),
    };
    const { mod, repository } = await loadModule({
      repository: {
        matchActiveTokenAndTouch: vi.fn(async () => ({ kind: "matched", token: record })),
      },
    });

    const context = await mod.authorizeRequest({ headers: { authorization: `Bearer ${token}` } } as any);
    expect(context.username).toBe("internal-admin");
    expect(context.jti).toBe("jwt-id-1");
    expect(repository.matchActiveTokenAndTouch).toHaveBeenCalledTimes(1);
  });

  it("logs out valid token by revoking active jti", async () => {
    const token = signToken(validPayload(), process.env.INTERNAL_AUTH_JWT_SECRET!);
    const now = new Date();
    const record = {
      username: "internal-admin",
      jti: "jwt-id-1",
      issuedAt: now,
      expiresAt: new Date(Date.now() + 60_000),
    };
    const { mod, repository } = await loadModule({
      repository: {
        matchActiveTokenAndTouch: vi.fn(async () => ({ kind: "matched", token: record })),
      },
    });

    const context = await mod.logout({ headers: { authorization: `Bearer ${token}` } } as any);
    expect(context.jti).toBe("jwt-id-1");
    expect(repository.revokeActiveToken).toHaveBeenCalledWith(expect.objectContaining({
      jti: "jwt-id-1",
      username: "internal-admin",
      reason: "logout",
      revokedAt: expect.any(Date),
    }));
  });

  it("builds and validates password hashes", async () => {
    const { mod } = await loadModule();
    expect(() => mod.buildPasswordHash("")).toThrow("Password is required");
    expect(() => mod.buildPasswordHash(undefined as any)).toThrow("Password is required");
    const hash = mod.buildPasswordHash("Passw0rd!123");
    expect(hash.startsWith("scrypt$")).toBe(true);
    expect(hash.split("$").length).toBe(3);
  });
});
