import crypto from "node:crypto";
import express from "express";
import request from "supertest";
import {
  calculateJwkThumbprint,
  exportJWK,
  generateKeyPair,
  SignJWT,
} from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";

type AuthFixtureOptions = {
  subject?: string | null;
  azp?: string | null;
  clientId?: string | null;
  scope?: string;
  includeIat?: boolean;
  includeExp?: boolean;
  proofTyp?: string | null;
  audience?: string | null;
  tokenPrivateKey?: CryptoKey;
  tokenPublicJwk?: Record<string, unknown>;
};

async function authFixture(htu: string, options: AuthFixtureOptions = {}) {
  const issuer = "https://identity.example.test/realms/news";
  const audience = "daily-ev-api";
  const generatedTokenKeys = options.tokenPrivateKey && options.tokenPublicJwk
    ? null
    : await generateKeyPair("RS256");
  const tokenPrivateKey = options.tokenPrivateKey || generatedTokenKeys!.privateKey;
  const tokenPublicJwk = options.tokenPublicJwk || await exportJWK(generatedTokenKeys!.publicKey);
  tokenPublicJwk.kid = "access-token-key";
  const proofKeys = await generateKeyPair("ES256");
  const proofPublicJwk = await exportJWK(proofKeys.publicKey);
  const proofJkt = await calculateJwkThumbprint(proofPublicJwk, "sha256");
  const tokenPayload: Record<string, unknown> = {
    scope: options.scope ?? "news:read",
    cnf: { jkt: proofJkt },
  };
  if (options.azp !== null) tokenPayload.azp = options.azp ?? "dashboard";
  if (options.clientId != null) tokenPayload.client_id = options.clientId;
  let tokenBuilder = new SignJWT(tokenPayload)
    .setProtectedHeader({ alg: "RS256", kid: tokenPublicJwk.kid })
    .setIssuer(issuer);
  if (options.audience !== null) tokenBuilder = tokenBuilder.setAudience(options.audience ?? audience);
  if (options.subject !== null) tokenBuilder = tokenBuilder.setSubject(options.subject ?? "operator");
  if (options.includeIat !== false) tokenBuilder = tokenBuilder.setIssuedAt();
  if (options.includeExp !== false) tokenBuilder = tokenBuilder.setExpirationTime("5m");
  const accessToken = await tokenBuilder.sign(tokenPrivateKey);
  const tokenHash = crypto.createHash("sha256").update(accessToken).digest("base64url");
  const createProof = async (overrides: {
    htm?: string;
    htu?: string;
    ath?: string;
    jti?: string;
  } = {}) => {
    const proofHeader: Record<string, unknown> = { alg: "ES256", jwk: proofPublicJwk };
    if (options.proofTyp !== null) proofHeader.typ = options.proofTyp ?? "dpop+jwt";
    return new SignJWT({
      htm: overrides.htm ?? "GET",
      htu: overrides.htu ?? htu,
      ath: overrides.ath ?? tokenHash,
      jti: overrides.jti ?? crypto.randomUUID(),
    })
      .setProtectedHeader(proofHeader)
      .setIssuedAt()
      .sign(proofKeys.privateKey);
  };
  const proof = await createProof();
  return {
    issuer,
    audience,
    accessToken,
    proof,
    createProof,
    jwksJson: JSON.stringify({ keys: [tokenPublicJwk] }),
    tokenPrivateKey,
    tokenPublicJwk,
  };
}

async function configuredMiddleware(
  fixture: Awaited<ReturnType<typeof authFixture>>,
  replayOptions: {
    maxPrincipals?: number;
    maxKeysPerPrincipal?: number;
    maxProofsPerPrincipal?: number;
    audience?: string;
  } = {},
) {
  vi.resetModules();
  vi.stubEnv("SKIP_DOTENV_LOAD", "true");
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("LOG_LEVEL", "silent");
  vi.stubEnv("OAUTH2_DPOP_ENABLED", "true");
  vi.stubEnv("OAUTH2_PUBLIC_ORIGIN", "https://api.example.test");
  vi.stubEnv("OAUTH2_ISSUER_URL", fixture.issuer);
  vi.stubEnv("OAUTH2_AUDIENCE", replayOptions.audience ?? fixture.audience);
  vi.stubEnv("OAUTH2_REQUIRED_SCOPES_CSV", "news:read");
  vi.stubEnv("OAUTH2_JWKS_JSON", fixture.jwksJson);
  vi.stubEnv("OAUTH2_JWKS_URI", "");
  vi.stubEnv("OAUTH2_DPOP_REPLAY_MAX_PRINCIPALS", String(replayOptions.maxPrincipals ?? 4_096));
  vi.stubEnv("OAUTH2_DPOP_REPLAY_MAX_KEYS_PER_PRINCIPAL", String(replayOptions.maxKeysPerPrincipal ?? 8));
  vi.stubEnv("OAUTH2_DPOP_REPLAY_MAX_PROOFS_PER_PRINCIPAL", String(replayOptions.maxProofsPerPrincipal ?? 256));
  const { createOAuthDpopAuthMiddleware } = await import("../src/security/oauthDpop.js");
  return createOAuthDpopAuthMiddleware();
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("OAuth DPoP middleware", () => {
  it("layers OAuth DPoP and the independently revocable internal session", async () => {
    const fixture = await authFixture("https://api.example.test/api/admin");
    vi.stubEnv("INTERNAL_AUTH_USERNAME", "internal-admin");
    vi.stubEnv("INTERNAL_AUTH_PASSWORD", "Passw0rd!123");
    vi.stubEnv("INTERNAL_AUTH_JWT_SECRET", "layered-auth-test-secret-that-is-at-least-32-bytes");
    vi.stubEnv("INTERNAL_AUTH_MIN_RESPONSE_MS", "0");
    vi.stubEnv("INTERNAL_AUTH_REQUIRE_PRIVATE_NETWORK", "false");
    const middleware = await configuredMiddleware(fixture);
    const { InternalAuthApplicationService } = await import("../src/services/internalAuth.js");
    let activeToken: any = null;
    const tokenRepository = {
      replaceActiveToken: vi.fn(async (token) => { activeToken = token; }),
      matchActiveTokenAndTouch: vi.fn(async (input) => (
        activeToken
        && activeToken.jti === input.jti
        && activeToken.username === input.username
        && activeToken.tokenHash === input.tokenHash
          ? { kind: "matched" as const, token: activeToken }
          : { kind: "miss" as const, reason: "inactive" as const }
      )),
      revokeActiveToken: vi.fn(async () => true),
    };
    const attemptRepository = {
      consumeRequest: vi.fn(async () => ({
        account: { rateLimited: false, rateRetryAfterMs: 0, lockRemainingMs: 0 },
        accountSource: { rateLimited: false, rateRetryAfterMs: 0, lockRemainingMs: 0 },
        rateLimited: false,
        rateRetryAfterMs: 0,
        lockRemainingMs: 0,
        rateLimitedBy: null,
        lockedBy: null,
      })),
      registerFailure: vi.fn(async () => ({
        account: { failedAttempts: 1, lockApplied: false, lockRemainingMs: 0 },
        accountSource: { failedAttempts: 1, lockApplied: false, lockRemainingMs: 0 },
        failedAttempts: 1,
        lockApplied: false,
        lockRemainingMs: 0,
        lockAppliedBy: null,
      })),
      clearSourceFailures: vi.fn(async () => undefined),
    };
    const internalAuth = new InternalAuthApplicationService(tokenRepository, attemptRepository);
    const internalSession = await internalAuth.authenticate("internal-admin", "Passw0rd!123", {
      ip: "127.0.0.1",
      headers: {},
    } as any);
    const app = express();
    app.use(middleware);
    app.get("/api/admin", async (incoming, response) => {
      try {
        const internal = await internalAuth.authorizeRequest(incoming);
        response.json({ oauth: incoming.oauth?.subject, internal: internal.username });
      } catch (error) {
        response.status(401).json({ code: (error as any)?.code || "internal_auth_failed" });
      }
    });

    const response = await request(app)
      .get("/api/admin")
      .set("Authorization", `DPoP ${fixture.accessToken}`)
      .set("DPoP", fixture.proof)
      .set("X-Internal-Authorization", `Bearer ${internalSession.token}`);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ oauth: "operator", internal: "internal-admin" });
  });

  it("validates htu against the configured public origin rather than forwarded request headers", async () => {
    const fixture = await authFixture("https://api.example.test/api/news");
    const middleware = await configuredMiddleware(fixture);
    const app = express();
    app.use(middleware);
    app.get("/api/news", (_request, response) => response.status(204).end());

    const response = await request(app)
      .get("/api/news?page=2")
      .set("Host", "attacker.example")
      .set("X-Forwarded-Proto", "http")
      .set("Authorization", `DPoP ${fixture.accessToken}`)
      .set("DPoP", fixture.proof);

    expect(response.status).toBe(204);
  });

  it("rejects a proof bound to a spoofed request host", async () => {
    const fixture = await authFixture("http://attacker.example/api/news");
    const middleware = await configuredMiddleware(fixture);
    const app = express();
    app.use(middleware);
    app.get("/api/news", (_request, response) => response.status(204).end());

    const response = await request(app)
      .get("/api/news")
      .set("Host", "attacker.example")
      .set("X-Forwarded-Proto", "http")
      .set("Authorization", `DPoP ${fixture.accessToken}`)
      .set("DPoP", fixture.proof);

    expect(response.status).toBe(401);
    expect(response.body).toEqual({ code: "invalid_token", detail: "OAuth DPoP authentication failed" });
    expect(response.headers["www-authenticate"]).toContain("OAuth DPoP authentication failed");
    expect(response.headers["www-authenticate"]).not.toContain("htu mismatch");
  });

  it.each([
    ["a token for a different resource", "other-resource-api"],
    ["a token with no audience claim", null],
  ] as const)("rejects %s", async (_label, tokenAudience) => {
    const fixture = await authFixture("https://api.example.test/api/news", {
      audience: tokenAudience,
    });
    const middleware = await configuredMiddleware(fixture);
    const app = express();
    app.use(middleware);
    app.get("/api/news", (_request, response) => response.status(204).end());

    const response = await request(app)
      .get("/api/news")
      .set("Authorization", `DPoP ${fixture.accessToken}`)
      .set("DPoP", fixture.proof);

    expect(response.status).toBe(401);
    expect(response.body).toEqual({ code: "invalid_token", detail: "OAuth DPoP authentication failed" });
  });

  it("fails closed when DPoP is enabled without a configured resource audience", async () => {
    const fixture = await authFixture("https://api.example.test/api/news");
    const middleware = await configuredMiddleware(fixture, { audience: "" });
    const app = express();
    app.use(middleware);
    app.get("/api/news", (_request, response) => response.status(204).end());

    const response = await request(app)
      .get("/api/news")
      .set("Authorization", `DPoP ${fixture.accessToken}`)
      .set("DPoP", fixture.proof);

    expect(response.status).toBe(503);
    expect(response.body.code).toBe("server_error");
    expect(response.body.detail).toMatch(/OAUTH2_AUDIENCE/);
  });

  it("rejects the same valid proof when it is replayed", async () => {
    const fixture = await authFixture("https://api.example.test/api/news");
    const middleware = await configuredMiddleware(fixture);
    const app = express();
    app.use(middleware);
    app.get("/api/news", (_request, response) => response.status(204).end());

    const send = () => request(app)
      .get("/api/news")
      .set("Authorization", `DPoP ${fixture.accessToken}`)
      .set("DPoP", fixture.proof);

    expect((await send()).status).toBe(204);
    const replay = await send();
    expect(replay.status).toBe(401);
    expect(replay.body).toEqual({ code: "invalid_token", detail: "OAuth DPoP authentication failed" });
    expect(replay.headers["www-authenticate"]).not.toContain("replay");
  });

  it("does not reserve a jti until ath and key binding validation succeeds", async () => {
    const fixture = await authFixture("https://api.example.test/api/news");
    const middleware = await configuredMiddleware(fixture);
    const app = express();
    app.use(middleware);
    app.get("/api/news", (_request, response) => response.status(204).end());
    const jti = crypto.randomUUID();
    const invalidProof = await fixture.createProof({ jti, ath: "invalid-token-hash" });
    const validProof = await fixture.createProof({ jti });

    const rejected = await request(app)
      .get("/api/news")
      .set("Authorization", `DPoP ${fixture.accessToken}`)
      .set("DPoP", invalidProof);
    const accepted = await request(app)
      .get("/api/news")
      .set("Authorization", `DPoP ${fixture.accessToken}`)
      .set("DPoP", validProof);

    expect(rejected.status).toBe(401);
    expect(accepted.status).toBe(204);
  });

  it("fails closed at replay capacity without evicting a live proof", async () => {
    const fixture = await authFixture("https://api.example.test/api/news");
    const middleware = await configuredMiddleware(fixture, { maxProofsPerPrincipal: 1 });
    const app = express();
    app.use(middleware);
    app.get("/api/news", (_request, response) => response.status(204).end());
    const secondProof = await fixture.createProof();

    const first = await request(app)
      .get("/api/news")
      .set("Authorization", `DPoP ${fixture.accessToken}`)
      .set("DPoP", fixture.proof);
    const atCapacity = await request(app)
      .get("/api/news")
      .set("Authorization", `DPoP ${fixture.accessToken}`)
      .set("DPoP", secondProof);
    const firstReplay = await request(app)
      .get("/api/news")
      .set("Authorization", `DPoP ${fixture.accessToken}`)
      .set("DPoP", fixture.proof);

    expect(first.status).toBe(204);
    expect(atCapacity.status).toBe(401);
    expect(firstReplay.status).toBe(401);
    expect(atCapacity.body.detail).toBe("OAuth DPoP authentication failed");
  });

  it("isolates an exhausted principal while preserving another principal partition", async () => {
    const first = await authFixture("https://api.example.test/api/news", { subject: "operator-a" });
    const firstWithAnotherKey = await authFixture("https://api.example.test/api/news", {
      subject: "operator-a",
      tokenPrivateKey: first.tokenPrivateKey,
      tokenPublicJwk: first.tokenPublicJwk,
    });
    const second = await authFixture("https://api.example.test/api/news", {
      subject: "operator-b",
      tokenPrivateKey: first.tokenPrivateKey,
      tokenPublicJwk: first.tokenPublicJwk,
    });
    const middleware = await configuredMiddleware(first, {
      maxPrincipals: 2,
      maxProofsPerPrincipal: 1,
    });
    const app = express();
    app.use(middleware);
    app.get("/api/news", (_request, response) => response.status(204).end());

    const firstAccepted = await request(app)
      .get("/api/news")
      .set("Authorization", `DPoP ${first.accessToken}`)
      .set("DPoP", first.proof);
    const firstAtQuota = await request(app)
      .get("/api/news")
      .set("Authorization", `DPoP ${firstWithAnotherKey.accessToken}`)
      .set("DPoP", firstWithAnotherKey.proof);
    const secondAccepted = await request(app)
      .get("/api/news")
      .set("Authorization", `DPoP ${second.accessToken}`)
      .set("DPoP", second.proof);
    const firstReplay = await request(app)
      .get("/api/news")
      .set("Authorization", `DPoP ${first.accessToken}`)
      .set("DPoP", first.proof);

    expect(firstAccepted.status).toBe(204);
    expect(firstAtQuota.status).toBe(401);
    expect(secondAccepted.status).toBe(204);
    expect(firstReplay.status).toBe(401);
  });

  it("checks baseline scopes before allocating a principal proof quota", async () => {
    const insufficient = await authFixture("https://api.example.test/api/news", {
      scope: "profile",
    });
    const authorized = await authFixture("https://api.example.test/api/news", {
      tokenPrivateKey: insufficient.tokenPrivateKey,
      tokenPublicJwk: insufficient.tokenPublicJwk,
    });
    const middleware = await configuredMiddleware(insufficient, { maxProofsPerPrincipal: 1 });
    const app = express();
    app.use(middleware);
    app.get("/api/news", (_request, response) => response.status(204).end());

    const rejected = await request(app)
      .get("/api/news")
      .set("Authorization", `DPoP ${insufficient.accessToken}`)
      .set("DPoP", insufficient.proof);
    const accepted = await request(app)
      .get("/api/news")
      .set("Authorization", `DPoP ${authorized.accessToken}`)
      .set("DPoP", authorized.proof);

    expect(rejected.status).toBe(403);
    expect(rejected.body.code).toBe("insufficient_scope");
    expect(accepted.status).toBe(204);
  });

  it.each([
    ["sub", { subject: null }],
    ["client attribution", { azp: null }],
    ["iat", { includeIat: false }],
    ["exp", { includeExp: false }],
  ] as const)("requires the access-token %s claim before accepting a proof", async (_claim, options) => {
    const fixture = await authFixture("https://api.example.test/api/news", options);
    const middleware = await configuredMiddleware(fixture);
    const app = express();
    app.use(middleware);
    app.get("/api/news", (_request, response) => response.status(204).end());

    const response = await request(app)
      .get("/api/news")
      .set("Authorization", `DPoP ${fixture.accessToken}`)
      .set("DPoP", fixture.proof);

    expect(response.status).toBe(401);
    expect(response.body).toEqual({ code: "invalid_token", detail: "OAuth DPoP authentication failed" });
  });

  it.each([
    ["missing", null],
    ["wrong case", "DPoP+JWT"],
    ["wrong type", "JWT"],
  ])("requires exact dpop+jwt proof typ when it is %s", async (_case, proofTyp) => {
    const fixture = await authFixture("https://api.example.test/api/news", { proofTyp });
    const middleware = await configuredMiddleware(fixture);
    const app = express();
    app.use(middleware);
    app.get("/api/news", (_request, response) => response.status(204).end());

    expect((await request(app)
      .get("/api/news")
      .set("Authorization", `DPoP ${fixture.accessToken}`)
      .set("DPoP", fixture.proof)).status).toBe(401);
  });
});
