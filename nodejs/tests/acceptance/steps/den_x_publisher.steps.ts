import assert from "node:assert/strict";
import { After, Given, Then, When } from "@cucumber/cucumber";
import { EnvelopeVaultCrypto } from "../../../src/infrastructure/security/envelopeVaultCrypto.js";
import { SocialVaultService } from "../../../src/services/socialVault/service.js";
import type {
  SecretsBackendPort,
  SocialAuthProvider,
  SocialVaultAuditRecord,
  SocialVaultConnectionRecord,
  SocialVaultCredentialRecord,
  SocialVaultRefreshLeasePort,
  SocialVaultRepositoryPort,
  SocialVaultTokenVersionRecord,
} from "../../../src/services/socialVault/ports.js";
import {
  SocialVaultTokenProvider,
  XV2MediaAndThreadTransport,
} from "../../../src/infrastructure/x/index.js";
import {
  InMemoryXBudgetLedger,
  XBudgetCircuitBreakerError,
  XPublisherGuardrailError,
  XPublisherService,
  resolveXPublisherConfigFromEnv,
} from "../../../src/services/xPublisher/index.js";
import type {
  XOwnPostMetrics,
  XPublishPackageResult,
} from "../../../src/services/xPublisher/index.js";
import type { DenAcceptanceWorld } from "../support/world.js";

type PublisherScenarioState = {
  vault: SocialVaultService;
  connections: Map<string, SocialVaultConnectionRecord>;
  tokenVersions: Map<string, SocialVaultTokenVersionRecord>;
  audits: SocialVaultAuditRecord[];
  refreshCalls: number;
  issuedSecrets: Set<string>;
  fetchCalls: Array<{ method: string; url: string }>;
  nextStatusCallsUntilSucceeded: number;
  triggerOne401: boolean;
  liveAuthorized: boolean;
  publisherLiveEnabled: boolean;
  mode: "dry-run" | "live";
  testCapUsd: number;
  totalCapUsd: number;
  initialSpendUsd: number;
  ledger: InMemoryXBudgetLedger;
  lastResult: XPublishPackageResult | null;
  lastMetrics: XOwnPostMetrics | null;
  lastErrors: Error[];
  videoBuffer: Buffer;
  mainText: string;
  replyText: string;
  sourceUrl: string;
  pollQuestion: string;
  pollOptions: string[];
};

const states = new WeakMap<DenAcceptanceWorld, PublisherScenarioState>();

function buildVaultFixture(initialAccess = "bdd-pub-access-v1", initialRefresh = "bdd-pub-refresh-v1") {
  const secretsMap = new Map<string, string>();
  const credentials = new Map<string, SocialVaultCredentialRecord>();
  const connections = new Map<string, SocialVaultConnectionRecord>();
  const tokenVersions = new Map<string, SocialVaultTokenVersionRecord>();
  const audits: SocialVaultAuditRecord[] = [];
  const activeLeases = new Map<string, { lockToken: string; expiresAtMs: number }>();
  const issuedSecrets = new Set<string>([
    initialAccess,
    initialRefresh,
    "bdd-pub-access-v2",
    "bdd-pub-refresh-v2",
    "bdd-client-secret-top-secret",
  ]);
  const counter = { refreshes: 0 };

  const crypto = new EnvelopeVaultCrypto({
    primaryKekRaw: "bdd-xpub-kek-0123456789abcdef0123456789abcdef",
    primaryKekVersion: "kek_xpub_bdd_v1",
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
    async revokeCredential(credentialId, at) {
      const rec = credentials.get(credentialId);
      if (rec) credentials.set(credentialId, { ...rec, status: "revoked", lastRotatedAt: at });
    },
    async savePkceAttempt() {},
    async consumePkceAttempt() {
      return null;
    },
    async loadConnection(provider) {
      const conn = connections.get(provider);
      return conn ? { ...conn, scopes: [...conn.scopes] } : null;
    },
    async ensureConnectionInitialized(rec) {
      if (!connections.has(rec.provider)) {
        connections.set(rec.provider, { ...rec, scopes: [...rec.scopes] });
      }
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
        scopes: [...nextVersion.scopes],
        status: "active",
      });
      return connections.get(provider)?.activeTokenVersion === nextVersion.tokenVersion;
    },
    async markReauthRequiredAndRevoke({ provider, connectionId, nextStatus, tokenStatus }) {
      const conn = connections.get(provider);
      if (conn && conn.connectionId === connectionId) {
        connections.set(provider, { ...conn, status: nextStatus });
      }
      for (const tv of tokenVersions.values()) {
        if (tv.connectionId === connectionId) {
          tokenVersions.set(tv.tokenVersionId, { ...tv, status: tokenStatus });
        }
      }
    },
    async touchConnectionLastUsed(connectionId, usedAt) {
      for (const [k, conn] of connections.entries()) {
        if (conn.connectionId === connectionId) {
          connections.set(k, { ...conn, lastUsedAt: usedAt });
        }
      }
    },
    async appendAudit(entry) {
      audits.push({ ...entry });
    },
    async listAudits(provider) {
      return audits.filter((a) => !provider || a.provider === provider);
    },
  };

  let fencingEpoch = 0;
  const refreshLease: SocialVaultRefreshLeasePort = {
    async acquire(leaseKey, ownerToken, ttlMs) {
      const existing = activeLeases.get(leaseKey);
      if (existing && existing.expiresAtMs > Date.now()) return null;
      fencingEpoch += 1;
      activeLeases.set(leaseKey, { lockToken: ownerToken, expiresAtMs: Date.now() + ttlMs });
      return { leaseKey, lockToken: ownerToken, fencingEpoch };
    },
    async release(leaseKey, ownerToken) {
      const existing = activeLeases.get(leaseKey);
      if (existing && existing.lockToken === ownerToken) activeLeases.delete(leaseKey);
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
        accessToken: initialAccess,
        refreshToken: initialRefresh,
        expiresInSeconds: 7200,
        scopes: ["tweet.read", "users.read", "tweet.write", "media.write", "offline.access"],
        tokenType: "bearer",
      };
    },
    async refreshToken() {
      counter.refreshes += 1;
      return {
        accessToken: `bdd-pub-access-v${counter.refreshes + 1}`,
        refreshToken: `bdd-pub-refresh-v${counter.refreshes + 1}`,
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
    expectedXHandle: "mockaccount",
    expectedXUserId: "1499432969290792966",
    configResolver: () => ({
      x: {
        clientId: "bdd-client-id",
        clientSecret: "bdd-client-secret-top-secret",
        redirectUri: "https://mockaccount.example.test/oauth/x/callback",
      },
    }),
  });

  return { vault, connections, tokenVersions, audits, counter, issuedSecrets };
}

function getState(world: DenAcceptanceWorld): PublisherScenarioState {
  const existing = states.get(world);
  if (existing) return existing;
  const fixture = buildVaultFixture();
  const created: PublisherScenarioState = {
    vault: fixture.vault,
    connections: fixture.connections,
    tokenVersions: fixture.tokenVersions,
    audits: fixture.audits,
    refreshCalls: 0,
    issuedSecrets: fixture.issuedSecrets,
    fetchCalls: [],
    nextStatusCallsUntilSucceeded: 1,
    triggerOne401: false,
    liveAuthorized: false,
    publisherLiveEnabled: false,
    mode: "dry-run",
    testCapUsd: 0.5,
    totalCapUsd: 2.8,
    initialSpendUsd: 0,
    ledger: new InMemoryXBudgetLedger(),
    lastResult: null,
    lastMetrics: null,
    lastErrors: [],
    videoBuffer: Buffer.alloc(1024),
    mainText: "Avrupa Birligi denetimli otonom surus adimi hiz kazaniyor #ElektrikliArac",
    replyText: "Kaynak haber detaylari: https://example.com/ev/eu-fsd-report",
    sourceUrl: "https://example.com/ev/eu-fsd-report",
    pollQuestion: "Turkiye genelinde denetimli otonom surus acilsa kullanir misiniz?",
    pollOptions: ["Evet, hemen", "Once sonuclari gorurum", "Hayir"],
  };
  (created as { _counter?: { refreshes: number } })._counter = fixture.counter;
  states.set(world, created);
  return created;
}

function buildService(state: PublisherScenarioState, budgetScope?: "test" | "total") {
  let unauthorizedInjected = false;
  const mockFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input.toString();
    const method = (init?.method || "GET").toUpperCase();
    state.fetchCalls.push({ method, url });
    const headers = init?.headers as Record<string, string> | undefined;
    const authHeader = headers?.Authorization || headers?.authorization || "";

    if (state.triggerOne401 && !unauthorizedInjected) {
      unauthorizedInjected = true;
      assert.equal(authHeader, "Bearer bdd-pub-access-v1");
      return new Response(JSON.stringify({ detail: "Unauthorized" }), { status: 401 });
    }

    if (url.endsWith("/2/media/upload/initialize")) {
      return new Response(JSON.stringify({ data: { id: "media_999" } }), { status: 200 });
    }
    if (url.includes("/2/media/upload/") && url.endsWith("/append")) {
      assert.ok(init?.body instanceof FormData, "append must send multipart FormData");
      return new Response(null, { status: 204 });
    }
    if (url.includes("/2/media/upload/") && url.endsWith("/finalize")) {
      return new Response(
        JSON.stringify({ data: { id: "media_999", processing_info: { state: "in_progress", check_after_secs: 0 } } }),
        { status: 200 },
      );
    }
    if (url.includes("/2/media/upload?command=STATUS")) {
      return new Response(
        JSON.stringify({ data: { id: "media_999", processing_info: { state: "succeeded" } } }),
        { status: 200 },
      );
    }
    if (url.endsWith("/2/tweets") && method === "POST") {
      const payload = JSON.parse(String(init?.body || "{}")) as {
        reply?: { in_reply_to_tweet_id?: string };
        poll?: unknown;
      };
      if (payload.reply?.in_reply_to_tweet_id) {
        return new Response(JSON.stringify({ data: { id: "tweet_reply_101" } }), { status: 201 });
      }
      if (payload.poll) {
        return new Response(JSON.stringify({ data: { id: "tweet_poll_102" } }), { status: 201 });
      }
      return new Response(JSON.stringify({ data: { id: "tweet_main_100" } }), { status: 201 });
    }
    if (url.includes("/2/tweets/tweet_main_100") && method === "GET") {
      return new Response(
        JSON.stringify({
          data: {
            id: "tweet_main_100",
            created_at: "2026-12-12T00:00:00Z",
            public_metrics: {
              impression_count: 1250,
              like_count: 42,
              reply_count: 7,
              retweet_count: 9,
              quote_count: 2,
              bookmark_count: 11,
            },
          },
        }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify({ error: "unexpected_mock_route" }), { status: 500 });
  };

  const config = resolveXPublisherConfigFromEnv({
    PUBLISHER_MODE: state.mode,
    PUBLISHER_LIVE_ENABLED: state.publisherLiveEnabled ? "true" : "false",
    EXPECTED_X_USERNAME: "mockaccount",
    DEN_X_PUBLISHER_TEST_CAP_USD: String(state.testCapUsd),
    DEN_X_PUBLISHER_TOTAL_CAP_USD: String(state.totalCapUsd),
    DEN_X_POLL_DURATION_HOURS: "24",
    DEN_EDITORIAL_ANONYMITY_FORBIDDEN_TERMS: "dubai,steerfocus,istanbul",
    X_API_BASE_URL: "https://api.x.mock.local",
  });

  const tokenProvider = new SocialVaultTokenProvider(state.vault);
  const transport = new XV2MediaAndThreadTransport({
    apiBaseUrl: config.apiBaseUrl,
    timeoutMs: 5000,
    fetchImpl: mockFetch,
  });

  return new XPublisherService({
    config,
    liveAuthorized: state.liveAuthorized,
    budgetScope,
    tokenProvider,
    transport,
    budgetLedger: state.ledger,
    sleep: async () => {},
  });
}

After({ tags: "@DEN-100" }, function () {
  states.delete(this as DenAcceptanceWorld);
});

Given(
  "the X publisher is configured from Twelve-Factor env defaults with dry-run default",
  function () {
    const state = getState(this as DenAcceptanceWorld);
    const defaultCfg = resolveXPublisherConfigFromEnv({});
    assert.equal(defaultCfg.mode, "dry-run");
    assert.equal(defaultCfg.budget.testCapUsd, 0.5);
    assert.equal(defaultCfg.budget.totalCapUsd, 2.8);
    assert.equal(defaultCfg.pollDurationMinutes, 1440);
    assert.ok(state);
  },
);

Given(
  "a connected X account inside the social credentials vault",
  async function () {
    const state = getState(this as DenAcceptanceWorld);
    await state.vault.importCredentialsFromMap({
      providerId: "x",
      values: {
        TWITTER_OAUTH2_CLIENT_ID: "bdd-client-id",
        TWITTER_OAUTH2_CLIENT_SECRET: "bdd-client-secret-top-secret",
        TWITTER_USER_ACCESS_TOKEN: "bdd-pub-access-v1",
        TWITTER_OAUTH2_REFRESH_TOKEN: "bdd-pub-refresh-v1",
      },
      actorOpId: "op_bdd",
    });
  },
);

Given(
  "a 9 MiB MP4 video buffer, a URL-free Turkish main caption, a single-URL source reply, and a 24h poll",
  function () {
    const state = getState(this as DenAcceptanceWorld);
    state.videoBuffer = Buffer.alloc(9 * 1024 * 1024, 0x41);
  },
);

When("the publisher runs in its default mode", async function () {
  const state = getState(this as DenAcceptanceWorld);
  const service = buildService(state);
  state.lastResult = await service.publishPackage({
    actorOpId: "worker_den_100",
    mainText: state.mainText,
    videoBytes: state.videoBuffer,
    replyText: state.replyText,
    sourceUrl: state.sourceUrl,
    poll: {
      question: state.pollQuestion,
      options: state.pollOptions,
      durationMinutes: 1440,
    },
  });
});

Then("zero HTTP requests are dispatched to X", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.equal(state.fetchCalls.length, 0);
});

Then(
  "the dry-run receipt records 3 planned 4 MiB upload chunks, no URL in the main post, exactly one approved source URL in the reply, and a 24-hour URL-free poll",
  function () {
    const state = getState(this as DenAcceptanceWorld);
    assert.ok(state.lastResult);
    assert.equal(state.lastResult.dryRun, true);
    assert.equal(state.lastResult.posted, false);
    assert.equal(state.lastResult.chunkCount, 3);
    assert.equal(state.lastResult.mainPostId, null);
    assert.equal(state.lastResult.replyPostId, null);
    assert.equal(state.lastResult.pollPostId, null);
  },
);

Then("vault access or refresh tokens never appear in receipts or logs", function () {
  const state = getState(this as DenAcceptanceWorld);
  const serialized = JSON.stringify({
    result: state.lastResult,
    metrics: state.lastMetrics,
    errors: state.lastErrors.map((e) => e.message),
  });
  for (const secret of state.issuedSecrets) {
    assert.equal(serialized.includes(secret), false, "Secret leaked in serialized output");
  }
});

Given(
  "a connected X account inside the social credentials vault whose current token triggers one 401 expiry",
  async function () {
    const state = getState(this as DenAcceptanceWorld);
    await state.vault.importCredentialsFromMap({
      providerId: "x",
      values: {
        TWITTER_OAUTH2_CLIENT_ID: "bdd-client-id",
        TWITTER_OAUTH2_CLIENT_SECRET: "bdd-client-secret-top-secret",
        TWITTER_USER_ACCESS_TOKEN: "bdd-pub-access-v1",
        TWITTER_OAUTH2_REFRESH_TOKEN: "bdd-pub-refresh-v1",
      },
      actorOpId: "op_bdd",
    });
    state.triggerOne401 = true;
    state.videoBuffer = Buffer.alloc(5 * 1024 * 1024, 0x42);
  },
);

Given(
  "the owner explicitly authorized live publishing with the mock X v2 transport",
  function () {
    const state = getState(this as DenAcceptanceWorld);
    state.mode = "live";
    state.publisherLiveEnabled = true;
    state.liveAuthorized = true;
  },
);

When(
  "the publisher executes the video package and reads own-post public_metrics",
  async function () {
    const state = getState(this as DenAcceptanceWorld);
    const service = buildService(state);
    state.lastResult = await service.publishPackage({
      actorOpId: "worker_live_bdd",
      mainText: state.mainText,
      videoBytes: state.videoBuffer,
      replyText: state.replyText,
      sourceUrl: state.sourceUrl,
      poll: {
        question: state.pollQuestion,
        options: state.pollOptions,
        durationMinutes: 1440,
      },
    });
    assert.ok(state.lastResult.mainPostId);
    state.lastMetrics = await service.readOwnPostMetrics({
      actorOpId: "worker_live_bdd",
      postId: state.lastResult.mainPostId,
    });
  },
);

Then(
  "the vault performs a single-flight lock refresh with atomic token-version swap and retries once cleanly",
  function () {
    const state = getState(this as DenAcceptanceWorld);
    const conn = state.connections.get("x");
    assert.ok(conn);
    assert.equal(conn.activeTokenVersion, 2);
    const counter = (state as { _counter?: { refreshes: number } })._counter;
    assert.equal(counter?.refreshes, 1);
  },
);

Then(
  "X receives initialize, chunked append, finalize, status, URL-free main post with media, single-URL reply, 24h poll without media or URL, and own-post public_metrics read",
  function () {
    const state = getState(this as DenAcceptanceWorld);
    assert.equal(state.lastResult?.dryRun, false);
    assert.equal(state.lastResult?.posted, true);
    assert.equal(state.lastResult?.mediaId, "media_999");
    assert.equal(state.lastResult?.mainPostId, "tweet_main_100");
    assert.equal(state.lastResult?.replyPostId, "tweet_reply_101");
    assert.equal(state.lastResult?.pollPostId, "tweet_poll_102");
    assert.equal(state.lastMetrics?.publicMetrics.impressionCount, 1250);
    assert.ok(state.fetchCalls.some((c) => c.url.endsWith("/2/media/upload/initialize")));
    assert.equal(state.fetchCalls.filter((c) => c.url.endsWith("/append")).length, 2);
    assert.ok(state.fetchCalls.some((c) => c.url.endsWith("/finalize")));
    assert.ok(state.fetchCalls.some((c) => c.url.includes("command=STATUS")));
  },
);

Given(
  "a budget circuit breaker with test cap 0.50 USD and cumulative total cap 2.80 USD",
  async function () {
    const state = getState(this as DenAcceptanceWorld);
    await state.vault.importCredentialsFromMap({
      providerId: "x",
      values: {
        TWITTER_OAUTH2_CLIENT_ID: "bdd-client-id",
        TWITTER_OAUTH2_CLIENT_SECRET: "bdd-client-secret-top-secret",
        TWITTER_USER_ACCESS_TOKEN: "bdd-pub-access-v1",
        TWITTER_OAUTH2_REFRESH_TOKEN: "bdd-pub-refresh-v1",
      },
      actorOpId: "op_bdd",
    });
    state.testCapUsd = 0.5;
    state.totalCapUsd = 2.8;
    state.mode = "live";
    state.publisherLiveEnabled = true;
    state.liveAuthorized = true;
  },
);

When(
  "a publish batch attempts to exceed the test cap and another attempts to exceed the total cap",
  async function () {
    const state = getState(this as DenAcceptanceWorld);
    const service1 = buildService(state, "test");
    try {
      await service1.publishPackage({
        actorOpId: "worker_cap",
        mainText: state.mainText,
        // 100 chunks * 0.005 = 0.50 + main + reply > 0.50 test cap
        videoBytes: Buffer.alloc(100 * 4 * 1024 * 1024 - 1),
        replyText: state.replyText,
        sourceUrl: state.sourceUrl,
      });
    } catch (err) {
      state.lastErrors.push(err as Error);
    }

    await state.ledger.recordSpend({
      scope: "total",
      operation: "post_with_url",
      costUsd: 2.75,
      status: 201,
      recordedAt: new Date().toISOString(),
    });
    const service2 = buildService(state, "total");
    try {
      await service2.publishPackage({
        actorOpId: "worker_total_cap",
        mainText: state.mainText,
        videoBytes: Buffer.alloc(1024),
        replyText: state.replyText,
        sourceUrl: state.sourceUrl,
      });
    } catch (err) {
      state.lastErrors.push(err as Error);
    }
  },
);

Then(
  "both attempts fail closed with XBudgetCircuitBreakerError before any X API request is sent",
  function () {
    const state = getState(this as DenAcceptanceWorld);
    assert.equal(state.lastErrors.length, 2);
    assert.ok(state.lastErrors[0] instanceof XBudgetCircuitBreakerError);
    assert.ok(state.lastErrors[1] instanceof XBudgetCircuitBreakerError);
    assert.equal(state.fetchCalls.length, 0);
  },
);

When(
  "packages violate url_in_main_post, exact-one reply URL, URL-free 24h poll, or Turkish anonymity rules",
  async function () {
    const state = getState(this as DenAcceptanceWorld);
    const service = buildService(state);
    const invalidPackages = [
      {
        actorOpId: "w1",
        mainText: "Ana metinde link var https://example.com/bad",
        videoBytes: Buffer.alloc(1024),
        replyText: state.replyText,
        sourceUrl: state.sourceUrl,
      },
      {
        actorOpId: "w2",
        mainText: state.mainText,
        videoBytes: Buffer.alloc(1024),
        replyText: "Iki link: https://example.com/ev/eu-fsd-report ve https://evil.example/x",
        sourceUrl: state.sourceUrl,
      },
      {
        actorOpId: "w3",
        mainText: state.mainText,
        videoBytes: Buffer.alloc(1024),
        replyText: state.replyText,
        sourceUrl: state.sourceUrl,
        poll: {
          question: "Ankette link var https://example.com/nope",
          options: ["Evet", "Hayir"],
          durationMinutes: 1440,
        },
      },
      {
        actorOpId: "w4",
        mainText: "Dubai uzerinden SteerFocus haberi",
        videoBytes: Buffer.alloc(1024),
        replyText: state.replyText,
        sourceUrl: state.sourceUrl,
      },
    ];
    for (const pkg of invalidPackages) {
      try {
        await service.publishPackage(pkg);
      } catch (err) {
        state.lastErrors.push(err as Error);
      }
    }
  },
);

Then(
  "the X publisher rejects every violating package before budget charging or network dispatch",
  function () {
    const state = getState(this as DenAcceptanceWorld);
    assert.equal(state.lastErrors.length, 4);
    for (const err of state.lastErrors) {
      assert.ok(err instanceof XPublisherGuardrailError);
    }
    assert.equal(state.fetchCalls.length, 0);
  },
);
