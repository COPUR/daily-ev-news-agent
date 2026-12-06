import fs from "node:fs";
import path from "node:path";
import express from "express";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "../src/config/env.js";
import { createDashboardCanonicalOriginMiddleware } from "../src/infrastructure/http/dashboardCanonicalOrigin.js";
import { productionSecurityConfigurationErrors } from "../src/security/runtimeSecurity.js";
import { ChannelModeService } from "../src/services/channels/service.js";
import type { ChannelConfigRecord, ChannelModeAuditRecord, ChannelModeRepositoryPort } from "../src/services/channels/ports.js";
import { InternalAuthApplicationService } from "../src/services/internalAuth.js";
import { PlatformAdminApplicationService } from "../src/services/platformAdmin/service.js";
import { createChannelsRouter } from "../src/routes/channels.js";
import { createPasskeyAuthRouter } from "../src/routes/passkeyAuth.js";

function createInMemoryAuthRepos() {
  const tokens = new Map<string, { username: string; jti: string; tokenHash: string; issuedAt: Date; expiresAt: Date }>();
  const tokenRepo = {
    replaceActiveToken: vi.fn(async (doc: any) => {
      tokens.set(doc.username, doc);
    }),
    matchActiveTokenAndTouch: vi.fn(async (args: any) => {
      const rec = tokens.get(args.username);
      if (!rec) return { kind: "miss", reason: "not_found" };
      if (rec.jti !== args.jti) return { kind: "miss", reason: "not_found" };
      if (rec.tokenHash !== args.tokenHash) return { kind: "miss", reason: "hash_mismatch" };
      if (rec.expiresAt.getTime() <= args.now.getTime()) return { kind: "miss", reason: "expired" };
      return { kind: "hit", token: rec };
    }),
    revokeActiveToken: vi.fn(async (args: any) => {
      tokens.delete(args.username);
    }),
  };

  let failCount = 0;
  let rateLimited = false;
  const attemptRepo = {
    consumeRequest: vi.fn(async () => ({
      account: { rateLimited, rateRetryAfterMs: rateLimited ? 60_000 : 0, lockRemainingMs: 0 },
      accountSource: { rateLimited, rateRetryAfterMs: rateLimited ? 60_000 : 0, lockRemainingMs: 0 },
      rateLimited,
      rateRetryAfterMs: rateLimited ? 60_000 : 0,
      lockRemainingMs: 0,
      rateLimitedBy: rateLimited ? "account" : null,
      lockedBy: null,
    })),
    registerFailure: vi.fn(async () => {
      failCount += 1;
      return {
        account: { failedAttempts: failCount, lockApplied: false, lockRemainingMs: 0 },
        accountSource: { failedAttempts: failCount, lockApplied: false, lockRemainingMs: 0 },
        failedAttempts: failCount,
        lockApplied: false,
        lockRemainingMs: 0,
        lockAppliedBy: null,
      };
    }),
    clearSourceFailures: vi.fn(async () => undefined),
    setRateLimited(flag: boolean) {
      rateLimited = flag;
    },
  };
  return { tokenRepo, attemptRepo };
}

function createInMemoryChannelRepo(): ChannelModeRepositoryPort & { audits: ChannelModeAuditRecord[] } {
  const configs = new Map<string, ChannelConfigRecord>();
  const audits: ChannelModeAuditRecord[] = [];
  return {
    audits,
    async listConfigs() {
      return [...configs.values()];
    },
    async getConfig(platform) {
      return configs.get(platform) ?? null;
    },
    async switchModeWithAudit(args) {
      const existing = configs.get(args.platform);
      const nextVersion = existing ? existing.version + 1 : 1;
      const channel: ChannelConfigRecord = {
        platform: args.platform,
        mode: args.toMode,
        version: nextVersion,
        updatedBy: args.actor,
        updatedAt: args.now.toISOString(),
      };
      configs.set(args.platform, channel);
      const audit: ChannelModeAuditRecord = {
        auditId: `audit-${audits.length + 1}`,
        channel: args.platform,
        fromMode: args.fromMode,
        toMode: args.toMode,
        actor: args.actor,
        role: args.role,
        reason: args.reason,
        occurredAt: args.now.toISOString(),
      };
      audits.push(audit);
      return { channel, audit };
    },
  };
}

describe("MVP-2 DEN-J7-APPROVE: RBAC, Channel Mode Switch & Regressions", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("assigns distinct owner vs operator roles, enforces owner-only access, and handles stale 401 / 429 / revoked JWT regressions", async () => {
    const { tokenRepo, attemptRepo } = createInMemoryAuthRepos();
    const prev = {
      user: env.INTERNAL_AUTH_USERNAME,
      pass: env.INTERNAL_AUTH_PASSWORD,
      secret: env.INTERNAL_AUTH_JWT_SECRET,
      minMs: env.INTERNAL_AUTH_MIN_RESPONSE_MS,
      testUser: (env as any).INTERNAL_AUTH_TEST_USERNAME,
      testPass: (env as any).INTERNAL_AUTH_TEST_PASSWORD,
      ownerUser: (env as any).INTERNAL_AUTH_TEST_OWNER_USERNAME,
      ownerPass: (env as any).INTERNAL_AUTH_TEST_OWNER_PASSWORD,
    };

    (env as any).INTERNAL_AUTH_USERNAME = "primary-owner";
    (env as any).INTERNAL_AUTH_PASSWORD = "owner-primary-secret-only";
    (env as any).INTERNAL_AUTH_JWT_SECRET = "unit-test-jwt-secret-at-least-32-bytes";
    (env as any).INTERNAL_AUTH_MIN_RESPONSE_MS = 0;
    (env as any).INTERNAL_AUTH_TEST_USERNAME = "den-test-operator";
    (env as any).INTERNAL_AUTH_TEST_PASSWORD = "test-operator-secret-only";
    (env as any).INTERNAL_AUTH_TEST_OWNER_USERNAME = "den-test-owner";
    (env as any).INTERNAL_AUTH_TEST_OWNER_PASSWORD = "test-owner-secret-only";

    try {
      const auth = new InternalAuthApplicationService(tokenRepo as any, attemptRepo as any);
      const platform = new PlatformAdminApplicationService(auth as any, {} as any, {} as any, { requireSecretAuth: true });
      const fakeReq = { ip: "127.0.0.1", headers: {}, socket: { remoteAddress: "127.0.0.1" } } as any;

      const opSession = await auth.authenticate("den-test-operator", "test-operator-secret-only", fakeReq);
      expect(opSession.role).toBe("operator");

      const ownerSession = await auth.authenticate("den-test-owner", "test-owner-secret-only", fakeReq);
      expect(ownerSession.role).toBe("owner");

      const opBiz = await platform.authorizeBusinessRequest({
        ...fakeReq,
        headers: { authorization: `Bearer ${opSession.token}` },
      });
      expect(opBiz.role).toBe("operator");

      await expect(platform.authorizeOwnerAccess({
        ...fakeReq,
        headers: { authorization: `Bearer ${opSession.token}` },
      })).rejects.toMatchObject({ statusCode: 403, code: "owner_role_required" });

      const ownerCtx = await platform.authorizeOwnerAccess({
        ...fakeReq,
        headers: { authorization: `Bearer ${ownerSession.token}` },
      });
      expect(ownerCtx.role).toBe("owner");
      expect(ownerCtx.username).toBe("den-test-owner");

      // Stale credential 401 regression
      await expect(auth.authenticate("den-test-operator", "stale-wrong-pass", fakeReq))
        .rejects.toMatchObject({ statusCode: 401, code: "auth_invalid_credentials" });

      // /authenticate rate limit 429 regression
      attemptRepo.setRateLimited(true);
      await expect(auth.authenticate("den-test-operator", "test-operator-secret-only", fakeReq))
        .rejects.toMatchObject({ statusCode: 429, code: "auth_rate_limited" });
      attemptRepo.setRateLimited(false);

      // Revoked JWT 401 regression without touching owner session
      await auth.logout({ ...fakeReq, headers: { authorization: `Bearer ${opSession.token}` } });
      await expect(auth.authorizeBearerToken(opSession.token))
        .rejects.toMatchObject({ statusCode: 401, code: "token_inactive" });
      const ownerStillValid = await auth.authorizeBearerToken(ownerSession.token);
      expect(ownerStillValid.username).toBe("den-test-owner");
    } finally {
      (env as any).INTERNAL_AUTH_USERNAME = prev.user;
      (env as any).INTERNAL_AUTH_PASSWORD = prev.pass;
      (env as any).INTERNAL_AUTH_JWT_SECRET = prev.secret;
      (env as any).INTERNAL_AUTH_MIN_RESPONSE_MS = prev.minMs;
      (env as any).INTERNAL_AUTH_TEST_USERNAME = prev.testUser;
      (env as any).INTERNAL_AUTH_TEST_PASSWORD = prev.testPass;
      (env as any).INTERNAL_AUTH_TEST_OWNER_USERNAME = prev.ownerUser;
      (env as any).INTERNAL_AUTH_TEST_OWNER_PASSWORD = prev.ownerPass;
    }
  });

  it("enforces owner-only channel switching, fail-closed dry-run default, and PUBLISHER_LIVE_ENABLED gate", async () => {
    const repo = createInMemoryChannelRepo();
    let liveAllowed = false;
    const service = new ChannelModeService(repo, {
      liveEnabled: () => liveAllowed,
      defaultXMode: () => "dry-run",
      now: () => new Date("2026-12-06T09:00:00.000Z"),
    });

    const app = express();
    app.use(express.json());
    app.use(createChannelsRouter({
      service,
      authorizeOperatorAccess: async () => ({
        username: "den-test-operator",
        role: "operator",
        jti: "jti-op",
        issuedAt: "2026-12-06T08:00:00.000Z",
        expiresAt: "2026-12-06T11:00:00.000Z",
      }),
      authorizeOwnerAccess: async (req) => {
        const callerRole = String(req.headers["x-test-role"] || "operator");
        if (callerRole !== "owner") {
          const err = Object.assign(new Error("Owner role required"), { statusCode: 403, code: "owner_role_required" });
          throw err;
        }
        return {
          username: "den-test-owner",
          role: "owner",
          jti: "jti-owner",
          issuedAt: "2026-12-06T08:00:00.000Z",
          expiresAt: "2026-12-06T11:00:00.000Z",
        };
      },
    }));

    const listRes = await request(app).get("/channels");
    expect(listRes.status).toBe(200);
    expect(listRes.body.channels.map((c: any) => [c.platform, c.mode])).toEqual([
      ["x", "dry-run"],
      ["youtube", "dry-run"],
      ["tiktok", "dry-run"],
      ["instagram", "dry-run"],
    ]);

    // Non-owner refused with 403
    const nonOwnerSwitch = await request(app)
      .post("/channels/youtube/switch")
      .set("x-test-role", "operator")
      .send({ mode: "live", reason: "unauthorized" });
    expect(nonOwnerSwitch.status).toBe(403);
    expect(repo.audits).toHaveLength(0);

    // Owner refused when PUBLISHER_LIVE_ENABLED=false (fail closed)
    const disabledLiveSwitch = await request(app)
      .post("/channels/x/switch")
      .set("x-test-role", "owner")
      .send({ mode: "live", reason: "no env flag" });
    expect(disabledLiveSwitch.status).toBe(403);
    expect(disabledLiveSwitch.body.code).toBe("channel_live_disabled");

    // Owner allowed when PUBLISHER_LIVE_ENABLED=true
    liveAllowed = true;
    const ownerLiveSwitch = await request(app)
      .post("/channels/youtube/switch")
      .set("x-test-role", "owner")
      .send({ mode: "live", reason: "owner approved live test" });
    expect(ownerLiveSwitch.status).toBe(200);
    expect(ownerLiveSwitch.body.channel.mode).toBe("live");
    expect(ownerLiveSwitch.body.audit).toMatchObject({
      channel: "youtube",
      fromMode: "dry-run",
      toMode: "live",
      actor: "den-test-owner",
    });

    // Reverting env guard forces fail-closed dry-run read
    liveAllowed = false;
    expect(await service.getChannelMode("youtube")).toBe("dry-run");
  });

  it("forbids INTERNAL_AUTH_TEST_OWNER_* in production and enforces passkey error + canonical origin regressions", async () => {
    const prodErrors = productionSecurityConfigurationErrors({
      NODE_ENV: "production",
      AUTH_MODE: "oidc",
      MONGODB_URI: "mongodb+srv://mongo-1.internal,mongo-2.internal,mongo-3.internal/db?replicaSet=rs0&tls=true",
      INTERNAL_AUTH_USERNAME: "owner",
      INTERNAL_AUTH_JWT_SECRET: "a-very-long-production-jwt-secret-32-chars",
      INTERNAL_AUTH_TEST_OWNER_USERNAME: "den-test-owner",
      INTERNAL_AUTH_TEST_OWNER_PASSWORD: "plaintext-should-fail",
      OAUTH2_DPOP_ENABLED: true,
      OAUTH2_PUBLIC_ORIGIN: "https://api.example.com",
      OAUTH2_ISSUER_URL: "https://auth.example.com/realms/den",
      OAUTH2_AUDIENCE: "daily-ev-api",
      OAUTH2_JWKS_URI: "https://auth.example.com/realms/den/protocol/openid-connect/certs",
      OAUTH2_REQUIRED_SCOPES: ["system:operations"],
      CORS_ALLOWED_ORIGINS: ["https://app.example.com"],
      APP_TRUST_PROXY_CIDRS: ["10.0.0.1/32"],
      INTERNAL_AUTH_PASSKEY_ALLOWED_ORIGINS: ["https://app.example.com"],
      SERVE_DASHBOARD_STATIC: false,
      EVENT_OUTBOX_ENABLED: false,
      RABBITMQ_URL: "amqps://mq.internal:5671/vhost",
    });
    expect(prodErrors.some((msg) => msg.includes("INTERNAL_AUTH_TEST_OWNER"))).toBe(true);

    // Passkey missing origin (400) + unexpected fault sanitized 500 regression
    const passkeyApp = express();
    passkeyApp.use(express.json());
    passkeyApp.use(createPasskeyAuthRouter({
      enabled: true,
      isPrivateRequest: () => true,
      assertStatusRequestAllowed: () => {},
      assertCeremonyRequestAllowed: () => {},
      getService: () => ({
        status: async () => {
          throw new Error("unexpected mongodb socket leak");
        },
        beginAuthentication: async () => ({} as any),
      } as any),
    }));

    const missingOrigin = await request(passkeyApp).post("/auth/passkeys/authentication/options").send({});
    expect(missingOrigin.status).toBe(400);
    expect(missingOrigin.body.code).toBe("passkey_origin_required");

    const sanitized500 = await request(passkeyApp)
      .get("/auth/passkeys/status")
      .set("Origin", "http://localhost:8000");
    expect(sanitized500.status).toBe(500);
    expect(sanitized500.body.code).toBe("passkey_internal_error");

    // Canonical origin 307 redirect regression
    const canonApp = express();
    canonApp.use(createDashboardCanonicalOriginMiddleware(8000, "http://localhost:8000"));
    canonApp.get("/dashboard/", (_req, res) => res.send("ok"));
    const redirectRes = await request(canonApp).get("/dashboard/").set("Host", "127.0.0.1:8000");
    expect(redirectRes.status).toBe(307);
    expect(redirectRes.headers.location).toBe("http://localhost:8000/dashboard/");
    expect(redirectRes.headers["cache-control"]).toBe("no-store");
  });

  it("exposes operator Bearer sign-in and owner-gated channel UI controls in dashboard assets", () => {
    const html = fs.readFileSync(path.resolve("public/dashboard/index.html"), "utf8");
    const appJs = fs.readFileSync(path.resolve("public/dashboard/app.js"), "utf8");
    expect(html).toContain('id="operatorBearerAuthDetails"');
    expect(html).toContain('id="adminBearerUsername"');
    expect(html).toContain('id="adminBearerPassword"');
    expect(html).toContain('id="adminBearerLoginBtn"');
    expect(appJs).toContain('cleanPath === "/channels"');
    expect(appJs).toContain('id="nlChannelsPanel"');
    expect(appJs).toContain("data-channel-switch=");
  });

  it("enforces operator vs owner authorization on newsletter approval, direct post-to-x refusal, and approve-and-post-to-x", async () => {
    vi.resetModules();
    const approveMock = vi.fn(async (args: any) => ({ approved: args.approved, actor: args.actor }));
    const publishMock = vi.fn(async (args: any) => ({
      dryRun: true,
      receipt: { id: "dryrun_1", mode: "dry-run", posted: false },
      actor: args.actor,
    }));
    vi.doMock("../src/services/newsletter/index.js", () => ({
      newsletterService: () => ({ approveNewsItem: approveMock }),
    }));
    vi.doMock("../src/services/newsPublishing/index.js", () => ({
      newsPublishingService: () => ({ approveAndPublishNews: publishMock }),
    }));

    try {
      const { createNewsletterRouter } = await import("../src/routes/newsletter.js");
      const app = express();
      app.use(express.json());
      app.use(createNewsletterRouter({
        markSourcesFetchedForRun: async () => ({}),
        authorizeHitlPublish: async () => {},
        authorizeOperatorAccess: async (req) => {
          const role = String(req.headers["x-test-role"] || "");
          if (!role) throw Object.assign(new Error("auth_required"), { statusCode: 401, code: "auth_required" });
          return { username: role === "owner" ? "den-test-owner" : "den-test-operator", role };
        },
        authorizeOwnerAccess: async (req) => {
          const role = String(req.headers["x-test-role"] || "");
          if (!role) throw Object.assign(new Error("auth_required"), { statusCode: 401, code: "auth_required" });
          if (role !== "owner") throw Object.assign(new Error("owner_role_required"), { statusCode: 403, code: "owner_role_required" });
          return { username: "den-test-owner", role: "owner" };
        },
      }));

      expect((await request(app).post("/newsletter/documents/doc-1/news/64a000000000000000000001/post-to-x").send({})).status).toBe(401);
      expect((await request(app).post("/newsletter/documents/doc-1/news/64a000000000000000000001/post-to-x").set("x-test-role", "operator").send({})).status).toBe(409);

      const opApproval = await request(app)
        .post("/newsletter/documents/doc-1/news/64a000000000000000000001/approval")
        .set("x-test-role", "operator")
        .send({ collectionId: "col-1", approved: true });
      expect(opApproval.status).toBe(403);

      const ownerApproval = await request(app)
        .post("/newsletter/documents/doc-1/news/64a000000000000000000001/approval")
        .set("x-test-role", "owner")
        .send({ collectionId: "col-1", approved: true });
      expect(ownerApproval.status).toBe(200);
      expect(approveMock).toHaveBeenCalledWith(expect.objectContaining({ actor: "den-test-owner" }));

      const opPublish = await request(app)
        .post("/newsletter/documents/doc-1/news/64a000000000000000000001/approve-and-post-to-x")
        .set("x-test-role", "operator")
        .send({});
      expect(opPublish.status).toBe(403);

      const ownerPublish = await request(app)
        .post("/newsletter/documents/doc-1/news/64a000000000000000000001/approve-and-post-to-x")
        .set("x-test-role", "owner")
        .send({ collectionId: "col-1", language: "tr", postedNewsId: "posted_1", confirmation: "ok" });
      expect(ownerPublish.status).toBe(200);
      expect(publishMock).toHaveBeenCalledWith(expect.objectContaining({ actor: "den-test-owner" }));
    } finally {
      vi.doUnmock("../src/services/newsletter/index.js");
      vi.doUnmock("../src/services/newsPublishing/index.js");
      vi.resetModules();
    }
  });
});
