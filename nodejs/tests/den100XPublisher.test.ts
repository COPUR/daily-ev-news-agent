import assert from "node:assert/strict";
import { describe, expect, it } from "vitest";
import { EnvelopeVaultCrypto } from "../src/infrastructure/security/envelopeVaultCrypto.js";
import {
  SocialVaultTokenProvider,
  XV2MediaAndThreadTransport,
} from "../src/infrastructure/x/index.js";
import { SocialVaultService } from "../src/services/socialVault/service.js";
import type {
  SecretsBackendPort,
  SocialAuthProvider,
  SocialVaultConnectionRecord,
  SocialVaultCredentialRecord,
  SocialVaultRefreshLeasePort,
  SocialVaultRepositoryPort,
  SocialVaultTokenVersionRecord,
} from "../src/services/socialVault/ports.js";
import {
  InMemoryXBudgetLedger,
  XBudgetCircuitBreaker,
  XBudgetCircuitBreakerError,
  XPublisherGuardrailError,
  XPublisherService,
  assertSafeXApiUrl,
  resolveXPublisherConfigFromEnv,
  validatePublishPackageContent,
} from "../src/services/xPublisher/index.js";

function createTestVault(opts?: { expireImmediately?: boolean }) {
  const secretsMap = new Map<string, string>();
  const credentials = new Map<string, SocialVaultCredentialRecord>();
  const connections = new Map<string, SocialVaultConnectionRecord>();
  const tokenVersions = new Map<string, SocialVaultTokenVersionRecord>();
  const activeLeases = new Map<string, { lockToken: string; expiresAtMs: number }>();
  let nowMs = Date.parse("2026-12-12T00:00:00.000Z");
  let refreshCount = 0;

  const crypto = new EnvelopeVaultCrypto({
    primaryKekRaw: "unit-xpub-kek-0123456789abcdef0123456789abcdef",
    primaryKekVersion: "kek_xpub_unit_v1",
  });

  const secretsBackend: SecretsBackendPort = {
    kind: "envelope-aes-gcm",
    async putSecret(slotRef, plaintextJson, aadContext) {
      const sealed = crypto.seal(plaintextJson, aadContext);
      secretsMap.set(slotRef, JSON.stringify(sealed));
      return { slotRef, dekKeyId: sealed.dekKeyId, kekVersion: sealed.kekVersion };
    },
    async getSecret(slotRef, aadContext) {
      const raw = secretsMap.get(slotRef);
      return raw ? crypto.open(JSON.parse(raw), aadContext) : null;
    },
    async shredSecret(slotRef) {
      secretsMap.delete(slotRef);
    },
  };

  const repository: SocialVaultRepositoryPort = {
    async upsertCredential(rec) {
      credentials.set(rec.credentialId, { ...rec });
    },
    async findCredential(provider) {
      for (const rec of credentials.values()) {
        if (rec.provider === provider && rec.status !== "revoked") return { ...rec };
      }
      return null;
    },
    async listCredentials(provider) {
      return [...credentials.values()].filter((r) => !provider || r.provider === provider);
    },
    async revokeCredential() {},
    async savePkceAttempt() {},
    async consumePkceAttempt() {
      return null;
    },
    async loadConnection(provider) {
      const conn = connections.get(provider);
      return conn ? { ...conn, scopes: [...conn.scopes] } : null;
    },
    async ensureConnectionInitialized(rec) {
      if (!connections.has(rec.provider)) connections.set(rec.provider, { ...rec, scopes: [...rec.scopes] });
    },
    async upsertConnection(rec) {
      connections.set(rec.provider, { ...rec, scopes: [...rec.scopes] });
    },
    async saveTokenVersion(rec) {
      tokenVersions.set(rec.tokenVersionId, { ...rec });
    },
    async listTokenVersions(connectionId) {
      return [...tokenVersions.values()].filter((v) => v.connectionId === connectionId);
    },
    async compareAndSwapActiveTokenVersion({ provider, connectionId, expectedCurrentVersion, nextVersion, leaseLockToken, now }) {
      const conn = connections.get(provider);
      if (!conn || conn.connectionId !== connectionId || conn.activeTokenVersion !== expectedCurrentVersion) {
        return false;
      }
      if (leaseLockToken && !leaseLockToken.startsWith("connect_")) {
        const lease = activeLeases.get(`vault:refresh:${connectionId}`);
        if (!lease || lease.lockToken !== leaseLockToken) {
          return false;
        }
      }
      for (const tv of tokenVersions.values()) {
        if (tv.connectionId === connectionId && tv.status === "active" && tv.tokenVersion < nextVersion.tokenVersion) {
          tokenVersions.set(tv.tokenVersionId, {
            ...tv,
            status: "superseded",
            supersededAt: now,
            supersededByVersion: nextVersion.tokenVersion,
          });
        }
      }
      tokenVersions.set(nextVersion.tokenVersionId, { ...nextVersion, status: "active" });
      connections.set(provider, {
        ...conn,
        activeTokenVersion: nextVersion.tokenVersion,
        accessTokenExpiresAt: nextVersion.accessTokenExpiresAt,
        refreshedAt: now,
        status: "active",
      });
      return connections.get(provider)?.activeTokenVersion === nextVersion.tokenVersion;
    },
    async markReauthRequiredAndRevoke() {},
    async touchConnectionLastUsed() {},
    async appendAudit() {},
    async listAudits() {
      return [];
    },
  };

  let fencingEpoch = 0;
  const refreshLease: SocialVaultRefreshLeasePort = {
    async acquire(leaseKey, ownerToken, ttlMs) {
      const cur = activeLeases.get(leaseKey);
      if (cur && cur.expiresAtMs > Date.now()) return null;
      fencingEpoch += 1;
      activeLeases.set(leaseKey, { lockToken: ownerToken, expiresAtMs: Date.now() + ttlMs });
      return { leaseKey, lockToken: ownerToken, fencingEpoch };
    },
    async release(leaseKey, ownerToken) {
      const cur = activeLeases.get(leaseKey);
      if (cur?.lockToken === ownerToken) activeLeases.delete(leaseKey);
    },
  };

  const provider: SocialAuthProvider = {
    providerId: "x",
    displayName: "X",
    authKind: "oauth2_pkce",
    requiredScopes: ["tweet.read", "users.read", "tweet.write", "media.write", "offline.access"],
    allowedScopes: ["tweet.read", "users.read", "tweet.write", "media.write", "offline.access"],
    budgetPolicy: { testCapUsd: 0.5, totalCapUsd: 2.8, rateLimitPolicyRef: "policy_x" },
    async startConnect() {
      return "https://x.com/i/oauth2/authorize";
    },
    async exchangeCode() {
      return {
        accessToken: "unit-access-v1",
        refreshToken: "unit-refresh-v1",
        expiresInSeconds: opts?.expireImmediately ? 1 : 7200,
        scopes: ["tweet.read", "users.read", "tweet.write", "media.write", "offline.access"],
        tokenType: "bearer",
      };
    },
    async refreshToken() {
      refreshCount += 1;
      await new Promise((r) => setTimeout(r, 20));
      return {
        accessToken: `unit-access-v${refreshCount + 1}`,
        refreshToken: `unit-refresh-v${refreshCount + 1}`,
        expiresInSeconds: 7200,
        scopes: ["tweet.read", "users.read", "tweet.write", "media.write", "offline.access"],
        tokenType: "bearer",
      };
    },
    async fetchAccountProfile() {
      return { accountId: "1499432969290792966", accountHandle: "mockaccount" };
    },
  };

  const vault = new SocialVaultService({
    repository,
    secretsBackend,
    refreshLease,
    providers: [provider],
    now: () => new Date(nowMs),
    expectedXHandle: "mockaccount",
    expectedXUserId: "1499432969290792966",
    configResolver: () => ({
      x: {
        clientId: "unit-client-id",
        clientSecret: "unit-client-secret-never-leak",
        redirectUri: "https://mockaccount.example.test/oauth/x/callback",
      },
    }),
  });

  return {
    vault,
    connections,
    advanceSeconds: (secs: number) => {
      nowMs += secs * 1000;
    },
    getRefreshCount: () => refreshCount,
  };
}

describe("DEN-100 X publisher domain, vault token refresh, chunked media upload, and budget breaker", () => {
  it("defaults to dry-run even when live is passed without explicit owner authorization and PUBLISHER_LIVE_ENABLED=true", async () => {
    const { vault } = createTestVault();
    await vault.importCredentialsFromMap({
      providerId: "x",
      values: {
        TWITTER_OAUTH2_CLIENT_ID: "unit-client-id",
        TWITTER_OAUTH2_CLIENT_SECRET: "unit-client-secret-never-leak",
        TWITTER_USER_ACCESS_TOKEN: "unit-access-v1",
        TWITTER_OAUTH2_REFRESH_TOKEN: "unit-refresh-v1",
      },
      actorOpId: "op_unit",
    });

    let fetchCount = 0;
    const config = resolveXPublisherConfigFromEnv({
      PUBLISHER_MODE: "live",
      PUBLISHER_LIVE_ENABLED: "false",
      X_API_BASE_URL: "https://api.x.mock.local",
    });
    const service = new XPublisherService({
      config,
      liveAuthorized: false,
      tokenProvider: new SocialVaultTokenProvider(vault),
      transport: new XV2MediaAndThreadTransport({
        apiBaseUrl: config.apiBaseUrl,
        timeoutMs: 3000,
        fetchImpl: async () => {
          fetchCount += 1;
          return new Response("{}", { status: 200 });
        },
      }),
      budgetLedger: new InMemoryXBudgetLedger(),
    });

    const res = await service.publishPackage({
      actorOpId: "worker_1",
      mainText: "AB yeni otonom surus duzenlemesi ureticilere net takvim sunuyor #EV",
      videoBytes: Buffer.alloc(5 * 1024 * 1024, 1),
      replyText: "Resmi kaynak metni: https://example.com/news/eu-reg",
      sourceUrl: "https://example.com/news/eu-reg",
      poll: {
        question: "Yeni yazilimi hemen test eder misiniz?",
        options: ["Evet", "Beklerim", "Hayir"],
        durationMinutes: 1440,
      },
    });

    expect(fetchCount).toBe(0);
    expect(res.dryRun).toBe(true);
    expect(res.posted).toBe(false);
    expect(res.chunkCount).toBe(2);
    expect(res.estimatedCostUsd).toBeGreaterThan(0.2);
    expect(JSON.stringify(res)).not.toContain("unit-access-v1");
  });

  it("uploads video chunks (INIT/APPEND/FINALIZE/STATUS), refreshes once on 401 via vault single-flight lock, posts main+reply+24h poll, and reads own metrics", async () => {
    const { vault, connections, getRefreshCount } = createTestVault();
    await vault.importCredentialsFromMap({
      providerId: "x",
      values: {
        TWITTER_OAUTH2_CLIENT_ID: "unit-client-id",
        TWITTER_OAUTH2_CLIENT_SECRET: "unit-client-secret-never-leak",
        TWITTER_USER_ACCESS_TOKEN: "unit-access-v1",
        TWITTER_OAUTH2_REFRESH_TOKEN: "unit-refresh-v1",
      },
      actorOpId: "op_unit",
    });

    let returned401 = false;
    let statusChecks = 0;
    const seenBodies: unknown[] = [];
    const appendChunks: Array<{ segmentIndex: string; size: number }> = [];

    const transport = new XV2MediaAndThreadTransport({
      apiBaseUrl: "https://api.x.mock.local",
      timeoutMs: 3000,
      fetchImpl: async (input, init) => {
        const url = String(input);
        const auth = (init?.headers as Record<string, string>)?.Authorization || "";
        if (!returned401) {
          returned401 = true;
          assert.equal(auth, "Bearer unit-access-v1");
          return new Response(JSON.stringify({ detail: "expired" }), { status: 401 });
        }
        assert.equal(auth, "Bearer unit-access-v2");
        if (url.endsWith("/2/media/upload/initialize")) {
          seenBodies.push(JSON.parse(String(init?.body)));
          return new Response(JSON.stringify({ data: { id: "med_123" } }), { status: 200 });
        }
        if (url.endsWith("/append")) {
          assert.ok(init?.body instanceof FormData, "append must pass FormData");
          const seg = String(init.body.get("segment_index"));
          const mediaBlob = init.body.get("media") as Blob;
          appendChunks.push({ segmentIndex: seg, size: mediaBlob.size });
          return new Response(null, { status: 204 });
        }
        if (url.endsWith("/finalize")) {
          return new Response(
            JSON.stringify({
              data: { id: "med_123", processing_info: { state: "pending", check_after_secs: 0 } },
            }),
            { status: 200 },
          );
        }
        if (url.includes("command=STATUS")) {
          statusChecks += 1;
          return new Response(
            JSON.stringify({
              data: {
                id: "med_123",
                processing_info: { state: statusChecks >= 2 ? "succeeded" : "in_progress", check_after_secs: 0 },
              },
            }),
            { status: 200 },
          );
        }
        if (url.endsWith("/2/tweets") && (init?.method || "GET") === "POST") {
          const parsed = JSON.parse(String(init?.body)) as {
            reply?: { in_reply_to_tweet_id?: string };
            poll?: { duration_minutes: number };
          };
          seenBodies.push(parsed);
          if (parsed.reply) return new Response(JSON.stringify({ data: { id: "tw_reply" } }), { status: 201 });
          if (parsed.poll) return new Response(JSON.stringify({ data: { id: "tw_poll" } }), { status: 201 });
          return new Response(JSON.stringify({ data: { id: "tw_main" } }), { status: 201 });
        }
        if (url.includes("/2/tweets/tw_main?tweet.fields=public_metrics")) {
          return new Response(
            JSON.stringify({
              data: {
                id: "tw_main",
                created_at: "2026-12-12T00:05:00Z",
                public_metrics: {
                  impression_count: 880,
                  like_count: 19,
                  reply_count: 3,
                  retweet_count: 4,
                  quote_count: 1,
                  bookmark_count: 6,
                },
              },
            }),
            { status: 200 },
          );
        }
        return new Response("{}", { status: 500 });
      },
    });

    const ledger = new InMemoryXBudgetLedger();
    const config = resolveXPublisherConfigFromEnv({
      PUBLISHER_MODE: "live",
      PUBLISHER_LIVE_ENABLED: "true",
      X_API_BASE_URL: "https://api.x.mock.local",
    });

    const service = new XPublisherService({
      config,
      liveAuthorized: true,
      tokenProvider: new SocialVaultTokenProvider(vault),
      transport,
      budgetLedger: ledger,
      sleep: async () => {},
    });

    const result = await service.publishPackage({
      actorOpId: "worker_live",
      mainText: "AB otonom surus karari sektore hiz kazandiriyor #Otonom",
      videoBytes: Buffer.alloc(6 * 1024 * 1024, 0x20),
      replyText: "Resmi kaynak: https://example.com/ev/source",
      sourceUrl: "https://example.com/ev/source",
      poll: {
        question: "Sizce 2026 sonuna kadar onay cikar mi?",
        options: ["Evet", "Hayir"],
        durationMinutes: 1440,
      },
    });

    expect(result.dryRun).toBe(false);
    expect(result.posted).toBe(true);
    expect(result.mainPostId).toBe("tw_main");
    expect(result.replyPostId).toBe("tw_reply");
    expect(result.pollPostId).toBe("tw_poll");
    expect(getRefreshCount()).toBe(1);
    expect(connections.get("x")?.activeTokenVersion).toBe(2);

    const metrics = await service.readOwnPostMetrics({
      actorOpId: "worker_live",
      postId: "tw_main",
    });
    expect(metrics.publicMetrics.likeCount).toBe(19);
    expect(metrics.publicMetrics.impressionCount).toBe(880);
    expect(await ledger.getCumulativeSpendUsd("total")).toBeCloseTo(0.261, 3);
    expect(seenBodies.length).toBe(4);
    expect(appendChunks).toEqual([
      { segmentIndex: "0", size: 4 * 1024 * 1024 },
      { segmentIndex: "1", size: 2 * 1024 * 1024 },
    ]);
  });

  it("coalesces concurrent vault refresh calls under single-flight lock", async () => {
    const { vault, getRefreshCount } = createTestVault();
    await vault.importCredentialsFromMap({
      providerId: "x",
      values: {
        TWITTER_OAUTH2_CLIENT_ID: "unit-client-id",
        TWITTER_OAUTH2_CLIENT_SECRET: "unit-client-secret-never-leak",
        TWITTER_USER_ACCESS_TOKEN: "unit-access-v1",
        TWITTER_OAUTH2_REFRESH_TOKEN: "unit-refresh-v1",
      },
      actorOpId: "op_unit",
    });
    const tokenProvider = new SocialVaultTokenProvider(vault);
    const results = await Promise.all([
      tokenProvider.forceRefreshAccessToken("w1"),
      tokenProvider.forceRefreshAccessToken("w2"),
      tokenProvider.forceRefreshAccessToken("w3"),
    ]);
    expect(getRefreshCount()).toBe(1);
    expect(new Set(results.map((r) => r.tokenVersion))).toEqual(new Set([2]));
  });

  it("enforces testCapUsd=0.50 and totalCapUsd=2.80 circuit breakers before dispatch", async () => {
    const ledger = new InMemoryXBudgetLedger();
    const breaker = new XBudgetCircuitBreaker(ledger, {
      enabled: true,
      testCapUsd: 0.5,
      totalCapUsd: 2.8,
      pricesUsd: {
        mediaInit: 0.005,
        mediaAppend: 0.005,
        mediaFinalize: 0.005,
        mediaStatus: 0.005,
        postCreate: 0.015,
        postWithUrl: 0.2,
        userRead: 0.01,
        ownPostRead: 0.001,
      },
    });

    await expect(breaker.assertCanSpend("test", 0.51)).rejects.toThrow(XBudgetCircuitBreakerError);
    await ledger.recordSpend({
      scope: "total",
      operation: "post_with_url",
      costUsd: 2.75,
      status: 201,
      recordedAt: new Date().toISOString(),
    });
    await expect(breaker.assertCanSpend("total", 0.06)).rejects.toThrow(XBudgetCircuitBreakerError);
  });

  it("rejects non-HTTPS or credentialed X_API_BASE_URL and validates main/reply/poll/anonymity rules", () => {
    expect(() => assertSafeXApiUrl("http://api.x.com")).toThrow();
    const credApiUrl = new URL("https://api.x.com");
    credApiUrl.username = "u";
    credApiUrl.password = "p";
    expect(() => assertSafeXApiUrl(credApiUrl.toString())).toThrow();
    expect(assertSafeXApiUrl("http://127.0.0.1:18080")).toBe("http://127.0.0.1:18080");

    expect(() =>
      validatePublishPackageContent(
        {
          mainText: "Ana metin link iceremez https://example.com",
          replyText: "Kaynak: https://example.com/ok",
          sourceUrl: "https://example.com/ok",
        },
        { maxMainChars: 1200, maxHashtags: 2, maxEmoji: 1, forbiddenTerms: ["acme_city", "acme_author"] },
      ),
    ).toThrow(XPublisherGuardrailError);

    expect(() =>
      validatePublishPackageContent(
        {
          mainText: "Temiz metin",
          replyText: "Kaynak yok burada",
          sourceUrl: "https://example.com/ok",
        },
        { maxMainChars: 1200, maxHashtags: 2, maxEmoji: 1, forbiddenTerms: ["dubai"] },
      ),
    ).toThrow(XPublisherGuardrailError);

    expect(() =>
      validatePublishPackageContent(
        {
          mainText: "Temiz metin",
          replyText: "Kaynak: https://example.com/ok",
          sourceUrl: "https://example.com/ok",
          poll: { question: "Anket linki https://bad.test", options: ["Evet", "Hayir"], durationMinutes: 1440 },
        },
        { maxMainChars: 1200, maxHashtags: 2, maxEmoji: 1, forbiddenTerms: ["dubai"] },
      ),
    ).toThrow(XPublisherGuardrailError);
  });

  it("reads dry-run own-post metrics safely and fails fast on media processing failure or non-401 errors", async () => {
    const { vault } = createTestVault();
    await vault.importCredentialsFromMap({
      providerId: "x",
      values: {
        TWITTER_OAUTH2_CLIENT_ID: "unit-client-id",
        TWITTER_OAUTH2_CLIENT_SECRET: "unit-client-secret-never-leak",
        TWITTER_USER_ACCESS_TOKEN: "unit-access-v1",
        TWITTER_OAUTH2_REFRESH_TOKEN: "unit-refresh-v1",
      },
      actorOpId: "op_unit",
    });

    const dryService = new XPublisherService({
      config: resolveXPublisherConfigFromEnv({ X_API_BASE_URL: "https://api.x.mock.local" }),
      tokenProvider: new SocialVaultTokenProvider(vault),
      transport: new XV2MediaAndThreadTransport({
        apiBaseUrl: "https://api.x.mock.local",
        fetchImpl: async () => {
          throw new Error("Should not call network in dry-run");
        },
      }),
      budgetLedger: new InMemoryXBudgetLedger(),
    });
    const dryMetrics = await dryService.readOwnPostMetrics({ actorOpId: "w_dry", postId: "tw_dry_1" });
    expect(dryMetrics.dryRun).toBe(true);
    expect(dryMetrics.chargedCostUsd).toBe(0);

    const failMediaService = new XPublisherService({
      config: resolveXPublisherConfigFromEnv({
        PUBLISHER_MODE: "live",
        PUBLISHER_LIVE_ENABLED: "true",
        X_API_BASE_URL: "https://api.x.mock.local",
      }),
      liveAuthorized: true,
      tokenProvider: new SocialVaultTokenProvider(vault),
      transport: new XV2MediaAndThreadTransport({
        apiBaseUrl: "https://api.x.mock.local",
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.endsWith("/initialize")) return new Response(JSON.stringify({ data: { id: "med_fail" } }), { status: 200 });
          if (url.endsWith("/append")) return new Response(null, { status: 204 });
          return new Response(
            JSON.stringify({ data: { id: "med_fail", processing_info: { state: "failed" } } }),
            { status: 200 },
          );
        },
      }),
      budgetLedger: new InMemoryXBudgetLedger(),
      sleep: async () => {},
    });

    await expect(
      failMediaService.publishPackage({
        actorOpId: "w_fail",
        mainText: "Temiz video haberi",
        videoBytes: Buffer.alloc(1024),
        replyText: "Kaynak: https://example.com/ok",
        sourceUrl: "https://example.com/ok",
      }),
    ).rejects.toThrow("processing failed");

    // Additional guardrail & error branches (>=85% guardrails.ts coverage)
    expect(() =>
      validatePublishPackageContent(
        { mainText: "A #bir #iki #uc", replyText: "K: https://example.com/ok", sourceUrl: "https://example.com/ok" },
        { maxMainChars: 1200, maxHashtags: 2, maxEmoji: 1, forbiddenTerms: [] },
      ),
    ).toThrow(XPublisherGuardrailError);
    expect(() =>
      validatePublishPackageContent(
        { mainText: "Haber \u{1F697}\u{26A1}", replyText: "K: https://example.com/ok", sourceUrl: "https://example.com/ok" },
        { maxMainChars: 1200, maxHashtags: 2, maxEmoji: 1, forbiddenTerms: [] },
      ),
    ).toThrow(XPublisherGuardrailError);
    const credSourceUrl = new URL("https://example.com/ok");
    credSourceUrl.username = "u";
    credSourceUrl.password = "p";
    expect(() =>
      validatePublishPackageContent(
        {
          mainText: "Temiz",
          replyText: `K: ${credSourceUrl.toString()}`,
          sourceUrl: credSourceUrl.toString(),
        },
        { maxMainChars: 1200, maxHashtags: 2, maxEmoji: 1, forbiddenTerms: [] },
      ),
    ).toThrow(XPublisherGuardrailError);
    expect(() =>
      validatePublishPackageContent(
        {
          mainText: "Temiz",
          replyText: "K: https://example.com/ok?token=leak",
          sourceUrl: "https://example.com/ok?token=leak",
        },
        { maxMainChars: 1200, maxHashtags: 2, maxEmoji: 1, forbiddenTerms: [] },
      ),
    ).toThrow(XPublisherGuardrailError);
    expect(() =>
      validatePublishPackageContent(
        {
          mainText: "Temiz",
          replyText: "K: https://example.com/ok",
          sourceUrl: "https://example.com/ok",
          poll: { question: "Anket", options: ["Tek"], durationMinutes: 1440 },
        },
        { maxMainChars: 1200, maxHashtags: 2, maxEmoji: 1, forbiddenTerms: [] },
      ),
    ).toThrow(XPublisherGuardrailError);
    expect(() =>
      validatePublishPackageContent(
        {
          mainText: "Temiz",
          replyText: "K: https://example.com/ok",
          sourceUrl: "https://example.com/ok",
          poll: {
            question: "Anket",
            options: ["Evet", "Yirmi bes karakteri asan bir secenek metni"],
            durationMinutes: 1440,
          },
        },
        { maxMainChars: 1200, maxHashtags: 2, maxEmoji: 1, forbiddenTerms: [] },
      ),
    ).toThrow(XPublisherGuardrailError);

    // Inspect recorded chunked FormData sizes from the 6 MiB upload test above? Covered per test below.
    // Turkish anonymity word-boundary matching: must NOT block "maliyet/kalite/analiz/faaliyet" for the owner-identifying term
    expect(() =>
      validatePublishPackageContent(
        {
          mainText: "Maliyet analizi kalite ve faaliyet raporu aciklandi #EV",
          replyText: "Kaynak: https://example.com/ok",
          sourceUrl: "https://example.com/ok",
        },
        { maxMainChars: 1200, maxHashtags: 2, maxEmoji: 1, forbiddenTerms: ["ali"] },
      ),
    ).not.toThrow();
    expect(() =>
      validatePublishPackageContent(
        {
          mainText: "Ali'nin aciklamasi yayinlandi",
          replyText: "Kaynak: https://example.com/ok",
          sourceUrl: "https://example.com/ok",
        },
        { maxMainChars: 1200, maxHashtags: 2, maxEmoji: 1, forbiddenTerms: ["ali"] },
      ),
    ).toThrow(XPublisherGuardrailError);

    // Extra www. or t.co link in replyText and URL inside poll options must fail closed
    expect(() =>
      validatePublishPackageContent(
        {
          mainText: "Temiz metin",
          replyText: "Kaynak: https://example.com/ok ve www.extra.test",
          sourceUrl: "https://example.com/ok",
        },
        { maxMainChars: 1200, maxHashtags: 2, maxEmoji: 1, forbiddenTerms: [] },
      ),
    ).toThrow(XPublisherGuardrailError);
    expect(() =>
      validatePublishPackageContent(
        {
          mainText: "Temiz metin",
          replyText: "Kaynak: https://example.com/ok",
          sourceUrl: "https://example.com/ok",
          poll: { question: "Soru", options: ["Evet", "www.bad.test"], durationMinutes: 1440 },
        },
        { maxMainChars: 1200, maxHashtags: 2, maxEmoji: 1, forbiddenTerms: [] },
      ),
    ).toThrow(XPublisherGuardrailError);
  });

  it("propagates non-401 HTTP errors without refreshing, enforces mediaPollMaxAttempts timeout, verifies append chunks, and supports totalCapUsd scope", async () => {
    const { vault, getRefreshCount } = createTestVault();
    await vault.importCredentialsFromMap({
      providerId: "x",
      values: {
        TWITTER_OAUTH2_CLIENT_ID: "unit-client-id",
        TWITTER_OAUTH2_CLIENT_SECRET: "unit-client-secret-never-leak",
        TWITTER_USER_ACCESS_TOKEN: "unit-access-v1",
        TWITTER_OAUTH2_REFRESH_TOKEN: "unit-refresh-v1",
      },
      actorOpId: "op_unit",
    });

    // 1. Non-401 HTTP 500 must propagate without calling refresh
    const server500Service = new XPublisherService({
      config: resolveXPublisherConfigFromEnv({
        PUBLISHER_MODE: "live",
        PUBLISHER_LIVE_ENABLED: "true",
        X_API_BASE_URL: "https://api.x.mock.local",
      }),
      liveAuthorized: true,
      tokenProvider: new SocialVaultTokenProvider(vault),
      transport: new XV2MediaAndThreadTransport({
        apiBaseUrl: "https://api.x.mock.local",
        fetchImpl: async () => new Response("server_err", { status: 500 }),
      }),
      budgetLedger: new InMemoryXBudgetLedger(),
    });
    await expect(
      server500Service.readOwnPostMetrics({ actorOpId: "w_500", postId: "tw_12345" }),
    ).rejects.toThrow("status 500");
    expect(getRefreshCount()).toBe(0);

    // 2. mediaPollMaxAttempts timeout and multipart append chunk verification (4 MiB + 1 MiB)
    const seenChunks: Array<{ seg: string; size: number }> = [];
    const timeoutService = new XPublisherService({
      config: resolveXPublisherConfigFromEnv({
        PUBLISHER_MODE: "live",
        PUBLISHER_LIVE_ENABLED: "true",
        DEN_X_MEDIA_STATUS_MAX_POLLS: "2",
        X_API_BASE_URL: "https://api.x.mock.local",
      }),
      liveAuthorized: true,
      tokenProvider: new SocialVaultTokenProvider(vault),
      transport: new XV2MediaAndThreadTransport({
        apiBaseUrl: "https://api.x.mock.local",
        fetchImpl: async (input, init) => {
          const url = String(input);
          if (url.endsWith("/initialize")) return new Response(JSON.stringify({ data: { id: "med_to" } }), { status: 200 });
          if (url.endsWith("/append")) {
            const form = init?.body as FormData;
            seenChunks.push({ seg: String(form.get("segment_index")), size: (form.get("media") as Blob).size });
            return new Response(null, { status: 204 });
          }
          if (url.endsWith("/finalize")) {
            return new Response(
              JSON.stringify({ data: { id: "med_to", processing_info: { state: "pending", check_after_secs: 0 } } }),
              { status: 200 },
            );
          }
          return new Response(
            JSON.stringify({ data: { id: "med_to", processing_info: { state: "pending", check_after_secs: 0 } } }),
            { status: 200 },
          );
        },
      }),
      budgetLedger: new InMemoryXBudgetLedger(),
      sleep: async () => {},
    });
    await expect(
      timeoutService.publishPackage({
        actorOpId: "w_timeout",
        mainText: "Temiz video",
        videoBytes: Buffer.alloc(5 * 1024 * 1024, 0x11),
        replyText: "Kaynak: https://example.com/ok",
        sourceUrl: "https://example.com/ok",
      }),
    ).rejects.toThrow("timed out after 2 status polls");
    expect(seenChunks).toEqual([
      { seg: "0", size: 4 * 1024 * 1024 },
      { seg: "1", size: 1 * 1024 * 1024 },
    ]);

    // 3. budgetScope="total" allows authorized live spending > testCapUsd (0.50) while still enforcing totalCapUsd (2.80)
    const ledger = new InMemoryXBudgetLedger();
    await ledger.recordSpend({
      scope: "total",
      operation: "post_with_url",
      costUsd: 0.6,
      status: 201,
      recordedAt: new Date().toISOString(),
    });
    const totalScopeService = new XPublisherService({
      config: resolveXPublisherConfigFromEnv({
        PUBLISHER_MODE: "live",
        PUBLISHER_LIVE_ENABLED: "true",
        X_API_BASE_URL: "https://api.x.mock.local",
      }),
      liveAuthorized: true,
      budgetScope: "total",
      tokenProvider: new SocialVaultTokenProvider(vault),
      transport: new XV2MediaAndThreadTransport({
        apiBaseUrl: "https://api.x.mock.local",
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.endsWith("/initialize")) return new Response(JSON.stringify({ data: { id: "med_tot" } }), { status: 200 });
          if (url.endsWith("/append")) return new Response(null, { status: 204 });
          if (url.endsWith("/finalize")) return new Response(JSON.stringify({ data: { id: "med_tot" } }), { status: 200 });
          return new Response(JSON.stringify({ data: { id: "tw_tot" } }), { status: 201 });
        },
      }),
      budgetLedger: ledger,
    });
    const resTotal = await totalScopeService.publishPackage({
      actorOpId: "w_tot",
      mainText: "Toplam butce testi",
      videoBytes: Buffer.alloc(1024),
      replyText: "Kaynak: https://example.com/ok",
      sourceUrl: "https://example.com/ok",
    });
    expect(resTotal.posted).toBe(true);
    expect(resTotal.budgetSnapshot.totalSpentUsd).toBeGreaterThan(0.8);
  });
});
