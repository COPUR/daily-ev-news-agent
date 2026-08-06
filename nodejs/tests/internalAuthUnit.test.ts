import { createHash, createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

type MockMongo = {
  InternalAuthTokenModel: {
    updateMany: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
    findOne: ReturnType<typeof vi.fn>;
    updateOne: ReturnType<typeof vi.fn>;
  };
};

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
    INTERNAL_AUTH_REQUIRE_PRIVATE_NETWORK: "true",
    INTERNAL_AUTH_ISSUER: "daily-ev-news-agent.test",
    INTERNAL_AUTH_AUDIENCE: "internal-api-test",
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
  mongo?: Partial<MockMongo["InternalAuthTokenModel"]>;
}) {
  applyEnv(options?.env || {});
  vi.resetModules();

  const mongo: MockMongo = {
    InternalAuthTokenModel: {
      updateMany: vi.fn(async () => ({ count: 0 })),
      create: vi.fn(async () => ({ _id: "000000000000000000000001" })),
      findOne: vi.fn(() => ({ lean: async () => null })),
      updateOne: vi.fn(async () => ({ matchedCount: 1, modifiedCount: 1 })),
    },
  };
  Object.assign(mongo.InternalAuthTokenModel, options?.mongo || {});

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

  vi.doMock("../src/infrastructure/mongodb/models.js", () => mongo);
  vi.doMock("../src/utils/logger.js", () => ({ logger }));

  const mod = await import("../src/services/internalAuth.js");
  return { mod, mongo, logger };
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

    const ok = await mod.authenticate("internal-admin", "Passw0rd!123");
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

    await expect(mod.authenticate("internal-admin", "wrong")).rejects.toMatchObject({ code: "auth_invalid_credentials" });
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
    const { mod, mongo } = await loadModule();
    const result = await mod.authenticate("internal-admin", "Passw0rd!123");
    expect(result.tokenType).toBe("Bearer");
    expect(result.token.split(".").length).toBe(3);
    expect(mongo.InternalAuthTokenModel.updateMany).toHaveBeenCalledTimes(2);
    expect(mongo.InternalAuthTokenModel.create).toHaveBeenCalledTimes(1);
  });

  it("rejects public client IPs when private-network auth policy is enabled", async () => {
    const { mod } = await loadModule({ env: { INTERNAL_AUTH_REQUIRE_PRIVATE_NETWORK: "true" } });
    await expect(
      mod.authenticate("internal-admin", "Passw0rd!123", {
        headers: {
          "x-forwarded-for": "8.8.8.8",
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
      headers: {
        "x-forwarded-for": "8.8.8.8",
        "x-request-id": "req-public-ip-allowed",
      },
    } as any);
    expect(result.token).toContain(".");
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
        headers: { "x-forwarded-for": "203.0.113.77", "x-request-id": "req-rate-1" },
      } as any),
    ).rejects.toMatchObject({ code: "auth_invalid_credentials", statusCode: 401 });

    await expect(
      mod.authenticate("internal-admin", "wrong", {
        headers: { "x-forwarded-for": "203.0.113.77", "x-request-id": "req-rate-2" },
      } as any),
    ).rejects.toMatchObject({ code: "auth_invalid_credentials", statusCode: 401 });

    await expect(
      mod.authenticate("internal-admin", "wrong", {
        headers: { "x-forwarded-for": "203.0.113.77", "x-request-id": "req-rate-3" },
      } as any),
    ).rejects.toMatchObject({ code: "auth_rate_limited", statusCode: 429 });

    await expect(
      mod.authenticate("internal-admin", "wrong", {
        headers: { "x-forwarded-for": "203.0.113.77", "x-request-id": "req-rate-4" },
      } as any),
    ).rejects.toMatchObject({ code: "auth_rate_limited", statusCode: 429 });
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
          headers: { "x-forwarded-for": "203.0.113.88", "x-request-id": "req-window-1" },
        } as any),
      ).rejects.toMatchObject({ code: "auth_invalid_credentials", statusCode: 401 });

      nowMs += 11_000;

      await expect(
        mod.authenticate("internal-admin", "wrong", {
          headers: { "x-forwarded-for": "203.0.113.88", "x-request-id": "req-window-2" },
        } as any),
      ).rejects.toMatchObject({ code: "auth_invalid_credentials", statusCode: 401 });
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("logs unhandled errors from downstream auth dependencies", async () => {
    const { mod, logger } = await loadModule({
      env: { INTERNAL_AUTH_REQUIRE_PRIVATE_NETWORK: "false" },
      mongo: {
        updateMany: vi.fn(async () => {
          throw new Error("db_write_failed");
        }),
      },
    });

    await expect(
      mod.authenticate("internal-admin", "Passw0rd!123", {
        headers: { "x-forwarded-for": "203.0.113.91", "x-request-id": "req-db-fail" },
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

  it("cleans stale in-memory rate-limit states when the map grows large", async () => {
    const { mod } = await loadModule({
      env: {
        INTERNAL_AUTH_REQUIRE_PRIVATE_NETWORK: "false",
        INTERNAL_AUTH_MIN_RESPONSE_MS: "0",
        INTERNAL_AUTH_MAX_FAILED_ATTEMPTS: "1",
        INTERNAL_AUTH_LOCKOUT_SECONDS: "60",
      },
    });

    let nowMs = 1_710_000_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    try {
      for (let i = 0; i < 51; i += 1) {
        const ip = `198.51.100.${i + 1}`;
        try {
          await mod.authenticate("internal-admin", "wrong", {
            headers: { "x-forwarded-for": ip, "x-request-id": `req-prune-${i}` },
          } as any);
        } catch {
          // expected: auth_invalid_credentials/auth_locked while building large in-memory rate state map
        }
      }

      nowMs += 25 * 60 * 60 * 1000;

      const ok = await mod.authenticate("internal-admin", "Passw0rd!123", {
        headers: { "x-forwarded-for": "10.1.2.3", "x-request-id": "req-prune-final" },
      } as any);
      expect(ok.tokenType).toBe("Bearer");
    } finally {
      nowSpy.mockRestore();
    }
  }, 10_000);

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
    const { mod, mongo } = await loadModule({
      mongo: {
        findOne: vi.fn(() => ({ lean: async () => null })),
      },
    });
    const token = signToken(validPayload(), process.env.INTERNAL_AUTH_JWT_SECRET!);
    await expect(mod.authorizeRequest({ headers: { authorization: `Bearer ${token}` } } as any)).rejects.toMatchObject({
      code: "token_inactive",
    });
    expect(mongo.InternalAuthTokenModel.findOne).toHaveBeenCalledTimes(1);
  });

  it("rejects subject mismatch and hash mismatch", async () => {
    const token = signToken(validPayload(), process.env.INTERNAL_AUTH_JWT_SECRET!);
    const now = new Date();

    const { mod: subjectMismatch } = await loadModule({
      mongo: {
        findOne: vi.fn(() => ({ lean: async () => ({
          _id: "000000000000000000000001",
          username: "other-user",
          jti: "jwt-id-1",
          tokenHash: createHash("sha256").update(token).digest("hex"),
          tokenActive: true,
          issuedAt: now,
          expiresAt: new Date(Date.now() + 60_000),
        }) })),
      },
    });
    await expect(subjectMismatch.authorizeRequest({ headers: { authorization: `Bearer ${token}` } } as any)).rejects.toMatchObject({
      code: "token_invalid",
    });

    const { mod: hashMismatch } = await loadModule({
      mongo: {
        findOne: vi.fn(() => ({ lean: async () => ({
          _id: "000000000000000000000002",
          username: "internal-admin",
          jti: "jwt-id-1",
          tokenHash: "deadbeef",
          tokenActive: true,
          issuedAt: now,
          expiresAt: new Date(Date.now() + 60_000),
        }) })),
      },
    });
    await expect(hashMismatch.authorizeRequest({ headers: { authorization: `Bearer ${token}` } } as any)).rejects.toMatchObject({
      code: "token_invalid",
    });
  });

  it("marks expired db records and rejects token", async () => {
    const token = signToken(validPayload(), process.env.INTERNAL_AUTH_JWT_SECRET!);
    const { mod, mongo } = await loadModule({
      mongo: {
        findOne: vi.fn(() => ({ lean: async () => ({
          _id: "000000000000000000000003",
          username: "internal-admin",
          jti: "jwt-id-1",
          tokenHash: createHash("sha256").update(token).digest("hex"),
          tokenActive: true,
          issuedAt: new Date(Date.now() - 120_000),
          expiresAt: new Date(Date.now() - 1_000),
        }) })),
      },
    });
    await expect(mod.authorizeRequest({ headers: { authorization: `Bearer ${token}` } } as any)).rejects.toMatchObject({
      code: "token_expired",
    });
    expect(mongo.InternalAuthTokenModel.updateOne).toHaveBeenCalledTimes(1);
  });

  it("authorizes valid token and updates lastUsedAt", async () => {
    const token = signToken(validPayload(), process.env.INTERNAL_AUTH_JWT_SECRET!);
    const now = new Date();
    const record = {
      _id: "000000000000000000000004",
      username: "internal-admin",
      jti: "jwt-id-1",
      tokenHash: createHash("sha256").update(token).digest("hex"),
      tokenActive: true,
      issuedAt: now,
      expiresAt: new Date(Date.now() + 60_000),
    };
    const { mod, mongo } = await loadModule({
      mongo: {
        findOne: vi.fn(() => ({ lean: async () => record })),
        updateOne: vi.fn(async () => ({ matchedCount: 1, modifiedCount: 1 })),
      },
    });

    const context = await mod.authorizeRequest({ headers: { authorization: `Bearer ${token}` } } as any);
    expect(context.username).toBe("internal-admin");
    expect(context.jti).toBe("jwt-id-1");
    expect(mongo.InternalAuthTokenModel.updateOne).toHaveBeenCalledTimes(1);
  });

  it("logs out valid token by revoking active jti", async () => {
    const token = signToken(validPayload(), process.env.INTERNAL_AUTH_JWT_SECRET!);
    const now = new Date();
    const record = {
      _id: "000000000000000000000005",
      username: "internal-admin",
      jti: "jwt-id-1",
      tokenHash: createHash("sha256").update(token).digest("hex"),
      tokenActive: true,
      issuedAt: now,
      expiresAt: new Date(Date.now() + 60_000),
    };
    const { mod, mongo } = await loadModule({
      mongo: {
        findOne: vi.fn(() => ({ lean: async () => record })),
        updateOne: vi.fn(async () => ({ matchedCount: 1, modifiedCount: 1 })),
      },
    });

    const context = await mod.logout({ headers: { authorization: `Bearer ${token}` } } as any);
    expect(context.jti).toBe("jwt-id-1");
    expect(mongo.InternalAuthTokenModel.updateOne).toHaveBeenCalled();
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
