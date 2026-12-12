import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import {
  EnvelopeVaultCrypto,
  OpenBaoTransitBackend,
  resolveVaultAuditHmacKeyFromEnv,
  resolveVaultCryptoFromEnv,
} from "../src/infrastructure/security/envelopeVaultCrypto.js";
import {
  ALL_SOCIAL_PROVIDERS,
  OAUTH1A_RETIREMENT_CUTOFF_ISO,
  SocialVaultService,
  VaultError,
  verifyVaultAuditChain,
} from "../src/services/socialVault/service.js";
import type {
  SecretsBackendPort,
  SocialAuthProvider,
  SocialVaultAuditRecord,
  SocialVaultConnectionRecord,
  SocialVaultCredentialRecord,
  SocialVaultRefreshLeasePort,
  SocialVaultRepositoryPort,
  SocialVaultTokenVersionRecord,
} from "../src/services/socialVault/ports.js";
import { createSocialVaultRouter } from "../src/routes/socialVault.js";
import { importVaultSecretsFromEnv, parseImportVaultCliArgs } from "../src/scripts/importVaultSecrets.js";

function createInMemoryVaultDeps(opts?: {
  now?: () => Date;
  secretsBackend?: SecretsBackendPort;
}) {
  const now = opts?.now ?? (() => new Date("2026-12-07T08:00:00.000Z"));
  const secretsMap = new Map<string, string>();
  const crypto = new EnvelopeVaultCrypto({
    primaryKekRaw: "test-kek-primary-0123456789abcdef0123456789abcdef",
    primaryKekVersion: "kek_v2",
    previousKeks: { kek_v1: "test-kek-previous-fedcba9876543210fedcba9876543210" },
  });

  const secretsBackend: SecretsBackendPort = opts?.secretsBackend ?? {
    kind: "envelope-aes-gcm",
    async putSecret(slotRef, plaintextJson, aadContext) {
      const sealed = crypto.seal(plaintextJson, aadContext);
      secretsMap.set(slotRef, JSON.stringify(sealed));
      return {
        slotRef,
        dekKeyId: sealed.dekKeyId,
        kekVersion: sealed.kekVersion,
      };
    },
    async getSecret(slotRef, aadContext) {
      const raw = secretsMap.get(slotRef);
      if (!raw) return null;
      return crypto.open(JSON.parse(raw), aadContext);
    },
    async shredSecret(slotRef) {
      secretsMap.delete(slotRef);
    },
  };

  const credentials = new Map<string, SocialVaultCredentialRecord>();
  const connections = new Map<string, SocialVaultConnectionRecord>();
  const tokenVersions = new Map<string, SocialVaultTokenVersionRecord>();
  const pkceAttempts = new Map<string, { stateHash: string; provider: string; encryptedVerifierRef: string; actorOpId: string; redirectUri: string; expiresAt: Date }>();
  const audits: SocialVaultAuditRecord[] = [];
  const activeLeases = new Map<string, { lockToken: string; fencingEpoch: number; expiresAtMs: number }>();
  let seqCounter = 0;

  const repository: SocialVaultRepositoryPort = {
    async upsertCredential(rec) {
      credentials.set(rec.credentialId, { ...rec });
    },
    async findCredential(provider) {
      for (const c of credentials.values()) {
        if (c.provider === provider && c.status !== "revoked") return { ...c };
      }
      return null;
    },
    async listCredentials(provider) {
      return [...credentials.values()].filter((c) => !provider || c.provider === provider).map((c) => ({ ...c }));
    },
    async revokeCredential(credentialId, at) {
      const rec = credentials.get(credentialId);
      if (rec) credentials.set(credentialId, { ...rec, status: "revoked", lastRotatedAt: at });
    },
    async savePkceAttempt(attempt) {
      pkceAttempts.set(attempt.stateHash, { ...attempt });
    },
    async consumePkceAttempt(stateHash, provider, currentNow) {
      const row = pkceAttempts.get(stateHash);
      if (!row || row.provider !== provider || row.expiresAt.getTime() <= currentNow.getTime()) return null;
      pkceAttempts.delete(stateHash);
      return { encryptedVerifierRef: row.encryptedVerifierRef, actorOpId: row.actorOpId, redirectUri: row.redirectUri };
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
    async touchConnectionLastUsed(connectionId, at) {
      for (const [provider, conn] of connections.entries()) {
        if (conn.connectionId === connectionId) {
          connections.set(provider, { ...conn, lastUsedAt: at });
          break;
        }
      }
    },
    async upsertConnection(rec) {
      connections.set(rec.provider, { ...rec, scopes: [...rec.scopes] });
    },
    async saveTokenVersion(rec) {
      tokenVersions.set(`${rec.connectionId}:${rec.tokenVersion}`, { ...rec, scopes: [...rec.scopes] });
    },
    async listTokenVersions(connectionId) {
      return [...tokenVersions.values()]
        .filter((v) => v.connectionId === connectionId)
        .sort((a, b) => a.tokenVersion - b.tokenVersion)
        .map((v) => ({ ...v, scopes: [...v.scopes] }));
    },
    async compareAndSwapActiveTokenVersion(args) {
      const current = connections.get(args.provider);
      if (!current || current.connectionId !== args.connectionId) return false;
      if (current.activeTokenVersion !== args.expectedCurrentVersion) return false;
      const staged = tokenVersions.get(`${args.connectionId}:${args.nextVersion.tokenVersion}`);
      if (!staged || staged.status !== "staged" || staged.leaseFencingToken !== args.leaseLockToken) {
        return false;
      }
      if (args.expectedCurrentVersion > 0) {
        const prev = tokenVersions.get(`${args.connectionId}:${args.expectedCurrentVersion}`);
        if (prev) {
          tokenVersions.set(`${args.connectionId}:${prev.tokenVersion}`, {
            ...prev,
            status: "superseded",
            supersededAt: args.now,
            supersededByVersion: args.nextVersion.tokenVersion,
          });
        }
      }
      tokenVersions.set(`${args.connectionId}:${args.nextVersion.tokenVersion}`, {
        ...staged,
        status: "active",
      });
      connections.set(args.provider, {
        ...current,
        activeTokenVersion: args.nextVersion.tokenVersion,
        accessTokenExpiresAt: args.nextVersion.accessTokenExpiresAt,
        refreshTokenExpiresAt: args.nextVersion.refreshTokenExpiresAt,
        refreshedAt: args.now,
        status: "active",
        scopes: [...args.nextVersion.scopes],
      });
      return true;
    },
    async markReauthRequiredAndRevoke(args) {
      const current = connections.get(args.provider);
      if (current) {
        connections.set(args.provider, { ...current, status: args.nextStatus });
      }
      for (const [key, tv] of tokenVersions.entries()) {
        if (tv.connectionId === args.connectionId && (tv.status === "active" || tv.status === "staged")) {
          tokenVersions.set(key, { ...tv, status: args.tokenStatus });
        }
      }
    },
    async appendAudit(entry) {
      seqCounter += 1;
      const prevEntrySha256 = audits.length ? audits[audits.length - 1]!.entrySha256 : "GENESIS";
      const recordWithoutHashes = { ...entry, seq: seqCounter, prevEntrySha256 };
      const materialized = crypto.signAuditRecord(recordWithoutHashes, "audit-hmac-secret-test-key");
      audits.push(materialized);
      return materialized;
    },
    async listAudits(limit = 50) {
      return audits.slice(-limit).reverse().map((a) => ({ ...a }));
    },
  };

  const refreshLease: SocialVaultRefreshLeasePort = {
    async acquire(leaseKey, ownerToken, ttlMs) {
      const nowMs = now().getTime();
      const existing = activeLeases.get(leaseKey);
      if (existing && existing.expiresAtMs > nowMs) {
        return null;
      }
      const nextEpoch = (existing?.fencingEpoch ?? 0) + 1;
      activeLeases.set(leaseKey, {
        lockToken: ownerToken,
        fencingEpoch: nextEpoch,
        expiresAtMs: nowMs + ttlMs,
      });
      return { leaseKey, lockToken: ownerToken, fencingEpoch: nextEpoch };
    },
    async release(leaseKey, ownerToken) {
      const existing = activeLeases.get(leaseKey);
      if (existing && existing.lockToken === ownerToken) {
        activeLeases.set(leaseKey, { ...existing, expiresAtMs: 0 });
      }
    },
  };

  return { now, crypto, secretsMap, secretsBackend, repository, refreshLease, audits, connections, tokenVersions, credentials };
}

function createFakeXProvider(overrides?: Partial<SocialAuthProvider>): {
  provider: SocialAuthProvider;
  refreshSpy: ReturnType<typeof vi.fn>;
  revokeSpy: ReturnType<typeof vi.fn>;
} {
  let refreshCounter = 0;
  const refreshSpy = vi.fn(async ({ refreshToken }: { refreshToken: string }) => {
    refreshCounter += 1;
    await new Promise((r) => setTimeout(r, 15));
    return {
      accessToken: `mock-access-rotated-${refreshCounter}`,
      refreshToken: `mock-refresh-rotated-${refreshCounter}-from-${refreshToken.slice(-4)}`,
      expiresInSeconds: 7200,
      scopes: ["tweet.read", "tweet.write", "users.read", "offline.access", "media.write"],
      tokenType: "bearer",
    };
  });
  const revokeSpy = vi.fn(async () => {});
  const provider: SocialAuthProvider = {
    providerId: "x",
    displayName: "X (@steerF0cus)",
    authKind: "oauth2_pkce",
    requiredScopes: ["tweet.read", "tweet.write", "users.read", "offline.access"],
    allowedScopes: ["tweet.read", "tweet.write", "users.read", "offline.access", "media.write"],
    budgetPolicy: {
      testCapUsd: 0.5,
      totalCapUsd: 2.8,
      rateLimitPolicyRef: "x_free_or_payg_v1",
    },
    async startConnect(cfg) {
      const url = new URL("https://x.com/i/oauth2/authorize");
      url.searchParams.set("response_type", "code");
      url.searchParams.set("client_id", cfg.clientId);
      url.searchParams.set("redirect_uri", cfg.redirectUri);
      url.searchParams.set("state", cfg.state);
      url.searchParams.set("code_challenge", cfg.codeChallenge);
      url.searchParams.set("code_challenge_method", "S256");
      return url.toString();
    },
    async exchangeCode({ code }) {
      return {
        accessToken: `mock-access-initial-${code}`,
        refreshToken: `mock-refresh-initial-${code}`,
        expiresInSeconds: 7200,
        scopes: ["tweet.read", "tweet.write", "users.read", "offline.access", "media.write"],
        tokenType: "bearer",
      };
    },
    refreshToken: refreshSpy,
    async fetchAccountProfile() {
      return { accountId: "1499432969290792966", accountHandle: "@steerF0cus" };
    },
    revokeToken: revokeSpy,
    ...overrides,
  };
  return { provider, refreshSpy, revokeSpy };
}

describe("DEN-97 Social Credentials Vault", () => {
  it("envelope-encrypts per-secret DEK with KEK + AAD, supports key rotation, and blocks ciphertext/AAD tampering", async () => {
    const crypto = new EnvelopeVaultCrypto({
      primaryKekRaw: "primary-kek-material-0123456789",
      primaryKekVersion: "kek_v2",
      previousKeks: { kek_v1: "old-kek-material-0123456789" },
    });
    const oldCrypto = new EnvelopeVaultCrypto({
      primaryKekRaw: "old-kek-material-0123456789",
      primaryKekVersion: "kek_v1",
    });

    const sealedV1 = oldCrypto.seal(JSON.stringify({ accessToken: "secret-tok-123" }), "conn_1:v1");
    expect(crypto.open(sealedV1, "conn_1:v1")).toContain("secret-tok-123");
    expect(() => crypto.open(sealedV1, "conn_1:v2")).toThrow();

    const sealedV2 = crypto.seal("payload", "conn_1:v2");
    expect(sealedV2.ciphertextB64).not.toContain("payload");
    expect(() => crypto.open({ ...sealedV2, ivB64: "AAAA" + sealedV2.ivB64.slice(4) }, "conn_1:v2")).toThrow();

    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ data: { data: { value: JSON.stringify({ ok: true }) } } }),
    })) as unknown as typeof fetch;
    const openBao = new OpenBaoTransitBackend({
      addr: "https://openbao.internal.example",
      token: "bao-test-token",
      fetchImpl: fetchMock,
    });
    expect(openBao.kind).toBe("openbao");
    expect(await openBao.getSecret("vault://den/test", "aad")).toBe(JSON.stringify({ ok: true }));
  });

  it("registers X active and all remaining platforms stubbed behind feature flags", async () => {
    const deps = createInMemoryVaultDeps();
    const { provider } = createFakeXProvider();
    const vault = new SocialVaultService({
      repository: deps.repository,
      secretsBackend: deps.secretsBackend,
      refreshLease: deps.refreshLease,
      providers: [provider],
      now: deps.now,
      featureFlags: { x: true },
      configResolver: () => ({
        x: {
          clientId: "x-client-id-123",
          clientSecret: "x-client-secret-topsecret",
          redirectUri: "https://news.example.com/oauth/x/callback",
        },
      }),
    });

    const providers = await vault.listProviders();
    expect(providers.map((p) => p.providerId)).toEqual([...ALL_SOCIAL_PROVIDERS]);
    const xMeta = providers.find((p) => p.providerId === "x");
    expect(xMeta?.enabled).toBe(true);
    expect(xMeta?.stub).toBe(false);
    expect(xMeta?.budgetPolicy.totalCapUsd).toBe(2.8);

    const disabledProviders = providers.filter((p) => p.providerId !== "x");
    expect(disabledProviders.length).toBeGreaterThanOrEqual(8);
    expect(disabledProviders.every((p) => !p.enabled && p.stub)).toBe(true);

    await expect(
      vault.startConnect({ providerId: "youtube", actorOpId: "op_1" }),
    ).rejects.toMatchObject({ code: "provider_not_enabled", statusCode: 501 });
  });

  it("enforces single-flight refresh lock + atomic tokenVersion CAS swap across concurrent workers + reuse detection", async () => {
    let clockMs = Date.parse("2026-12-07T08:00:00.000Z");
    const now = () => new Date(clockMs);
    const deps = createInMemoryVaultDeps({ now });
    const { provider, refreshSpy } = createFakeXProvider();
    const vault = new SocialVaultService({
      repository: deps.repository,
      secretsBackend: deps.secretsBackend,
      refreshLease: deps.refreshLease,
      providers: [provider],
      now,
      featureFlags: { x: true },
      expectedXUserId: "1499432969290792966",
      expectedXHandle: "@steerF0cus",
      configResolver: () => ({
        x: {
          clientId: "x-client-id-123",
          clientSecret: "x-client-secret-topsecret",
          redirectUri: "https://news.example.com/oauth/x/callback",
        },
      }),
    });

    const start = await vault.startConnect({ providerId: "x", actorOpId: "op_owner_1" });
    const stateParam = new URL(start.authorizationUrl).searchParams.get("state")!;
    const connected = await vault.completeCallback({
      providerId: "x",
      code: "authcode1",
      state: stateParam,
      actorOpId: "op_owner_1",
    });
    expect(connected.activeTokenVersion).toBe(1);
    expect(JSON.stringify(connected)).not.toContain("mock-access-initial");
    expect(JSON.stringify(connected)).not.toContain("mock-refresh-initial");

    // Advance clock into expiry preflight window so 5 workers concurrently request access token.
    clockMs += 7150 * 1000;
    const tokens = await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        vault.getValidAccessToken({ providerId: "x", actorOpId: `worker_${idx}` }),
      ),
    );
    expect(refreshSpy).toHaveBeenCalledTimes(1);
    expect(new Set(tokens.map((t) => t.accessToken))).toEqual(new Set(["mock-access-rotated-1"]));
    expect(new Set(tokens.map((t) => t.tokenVersion))).toEqual(new Set([2]));

    const versions = await deps.repository.listTokenVersions(connected.connectionId);
    expect(versions.map((v) => `${v.tokenVersion}:${v.status}`)).toEqual(["1:superseded", "2:active"]);
    expect(verifyVaultAuditChain(deps.audits, deps.crypto, "audit-hmac-secret-test-key")).toBe(true);

    // Mutate one audit row -> tamper check fails.
    const tampered = [...deps.audits];
    tampered[0] = { ...tampered[0]!, action: "tampered_action" };
    expect(verifyVaultAuditChain(tampered, deps.crypto, "audit-hmac-secret-test-key")).toBe(false);

    // Upstream invalid_grant triggers reuse detection -> reauth_required + shredded secrets.
    refreshSpy.mockRejectedValueOnce(Object.assign(new Error("invalid_grant"), { status: 400 }));
    await expect(vault.refreshConnection({ providerId: "x", actorOpId: "op_owner_1" })).rejects.toThrow();
    const afterFailure = await deps.repository.loadConnection("x");
    expect(afterFailure?.status).toBe("reauth_required");
    expect(deps.secretsMap.has(`vault://den/connections/${connected.connectionId}/tokens/v2`)).toBe(false);
    expect(deps.audits.some((a) => a.action === "reuse_detected")).toBe(true);
  });

  it("enforces passkey step-up freshness (<= 300s), blocks OAuth 1.0a after retirement, returns zero secrets over HTTP, and imports chmod-600 tokens.env without printing", async () => {
    const deps = createInMemoryVaultDeps();
    const { provider, revokeSpy } = createFakeXProvider();
    const vault = new SocialVaultService({
      repository: deps.repository,
      secretsBackend: deps.secretsBackend,
      refreshLease: deps.refreshLease,
      providers: [provider],
      now: deps.now,
      featureFlags: { x: true },
      expectedXUserId: "1499432969290792966",
      expectedXHandle: "@steerF0cus",
      configResolver: () => ({
        x: {
          clientId: "x-client-id-123",
          clientSecret: "x-client-secret-topsecret",
          redirectUri: "https://news.example.com/oauth/x/callback",
        },
      }),
    });

    // Chmod 600 non-printing tokens.env import
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "den-vault-import-"));
    const tokensPath = path.join(tmpDir, "tokens.env");
    fs.writeFileSync(
      tokensPath,
      [
        "TWITTER_OAUTH2_CLIENT_ID=x-client-id-123",
        "TWITTER_OAUTH2_CLIENT_SECRET=x-client-secret-topsecret",
        "TWITTER_USER_ACCESS_TOKEN=imported-access-secret-value-xyz",
        "TWITTER_OAUTH2_REFRESH_TOKEN=imported-refresh-secret-value-xyz",
        "TWITTER_API_KEY=legacy-oauth1-key-must-retire",
      ].join("\n"),
      { mode: 0o600 },
    );

    const logLines: string[] = [];
    const importSummary = await importVaultSecretsFromEnv({
      vault,
      tokensFilePath: tokensPath,
      actorOpId: "op_cli_migration",
      log: (msg) => logLines.push(msg),
    });
    expect(importSummary.status).toBe("imported");
    expect(importSummary.legacyOAuth1RetireBy).toBe(OAUTH1A_RETIREMENT_CUTOFF_ISO);
    const combinedOutput = JSON.stringify(importSummary) + logLines.join("\n");
    expect(combinedOutput).not.toContain("imported-access-secret-value-xyz");
    expect(combinedOutput).not.toContain("imported-refresh-secret-value-xyz");
    expect(combinedOutput).not.toContain("x-client-secret-topsecret");
    expect(combinedOutput).not.toContain("legacy-oauth1-key-must-retire");

    // Insecure 0644 tokens.env must fail closed
    fs.chmodSync(tokensPath, 0o644);
    await expect(
      importVaultSecretsFromEnv({ vault, tokensFilePath: tokensPath, actorOpId: "op_cli" }),
    ).rejects.toThrow(/0600/);
    fs.rmSync(tmpDir, { recursive: true, force: true });

    // OAuth 1.0a new credential creation refused
    await expect(
      vault.registerLegacyOAuth1Warning({ providerId: "x", actorOpId: "op_owner_1" }),
    ).rejects.toBeInstanceOf(VaultError);

    // HTTP surface + <=300s passkey step-up enforcement
    let stepUpAgeSeconds = 301;
    const app = express();
    app.use(express.json());
    app.use(
      "/api",
      createSocialVaultRouter(vault, {
        authorizeAdmin: async () => {},
        requireStepUp: async (_req, action) => {
          if (stepUpAgeSeconds > 300) {
            throw new VaultError(`Passkey step-up required for ${action}`, "passkey_stepup_required", 403);
          }
          return { actorOpId: "op_owner_1" };
        },
      }),
    );

    const listRes = await request(app).get("/api/vault/providers");
    expect(listRes.status).toBe(200);
    expect(JSON.stringify(listRes.body)).not.toContain("imported-access-secret");
    expect(JSON.stringify(listRes.body)).not.toContain("imported-refresh-secret");

    const staleRevoke = await request(app).delete("/api/vault/providers/x/connection");
    expect(staleRevoke.status).toBe(403);
    expect(staleRevoke.body.code).toBe("passkey_stepup_required");

    stepUpAgeSeconds = 45;
    const startRes = await request(app).post("/api/vault/providers/x/connect");
    expect(startRes.status).toBe(200);
    const state = new URL(startRes.body.authorizationUrl).searchParams.get("state") || "";
    expect(state.length).toBeGreaterThan(10);

    const badCb = await request(app).post("/api/vault/providers/x/callback").send({ code: "" });
    expect(badCb.status).toBe(400);

    const okCb = await request(app)
      .post("/api/vault/providers/x/callback")
      .send({ code: "http-pkce-code", state });
    expect(okCb.status).toBe(200);
    expect(okCb.body.status).toBe("active");
    expect(JSON.stringify(okCb.body)).not.toContain("fresh-access");
    expect(JSON.stringify(okCb.body)).not.toContain("fresh-refresh");

    const refreshHttpRes = await request(app).post("/api/vault/providers/x/refresh");
    expect(refreshHttpRes.status).toBe(200);
    expect(JSON.stringify(refreshHttpRes.body)).not.toContain("mock-access-rotated");

    const unknownRes = await request(app).post("/api/vault/providers/unknown_social/refresh");
    expect(unknownRes.status).toBe(404);

    const auditsRes = await request(app).get("/api/vault/audits?limit=10");
    expect(auditsRes.status).toBe(200);
    expect(Array.isArray(auditsRes.body.audits)).toBe(true);
    expect(auditsRes.body.audits.length).toBeGreaterThan(0);

    const revokeRes = await request(app).delete("/api/vault/providers/x/connection");
    expect(revokeRes.status).toBe(200);
    expect(revokeRes.body.status).toBe("revoked");
    expect(revokeSpy).toHaveBeenCalledTimes(1);
    expect(deps.secretsMap.has(`vault://den/connections/${importSummary.connectionId}/tokens/v1`)).toBe(false);
  });

  it("fails closed on missing audit HMAC key outside test mode, parses multi-version previous KEKs, enforces OpenBao AAD, and parses CLI args", async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevHmac = process.env.DEN_VAULT_AUDIT_HMAC_KEY;
    const prevKek = process.env.DEN_VAULT_KEK_PRIMARY;
    const prevMaster = process.env.RUNTIME_SECRETS_MASTER_KEY;
    const prevPrevKek = process.env.DEN_VAULT_KEK_PREVIOUS;
    try {
      delete process.env.DEN_VAULT_AUDIT_HMAC_KEY;
      delete process.env.DEN_VAULT_KEK_PRIMARY;
      delete process.env.RUNTIME_SECRETS_MASTER_KEY;
      process.env.NODE_ENV = "production";
      expect(() => resolveVaultAuditHmacKeyFromEnv()).toThrow(/DEN_VAULT_AUDIT_HMAC_KEY/);

      process.env.NODE_ENV = "test";
      const ephemeralHmac = resolveVaultAuditHmacKeyFromEnv();
      expect(ephemeralHmac.length).toBeGreaterThanOrEqual(32);

      process.env.DEN_VAULT_KEK_PRIMARY = "primary-test-kek-v3";
      process.env.DEN_VAULT_KEK_PREVIOUS = "kek_v1=old1,kek_v2=old2";
      const rotatedCrypto = resolveVaultCryptoFromEnv(true);
      expect(rotatedCrypto).toBeInstanceOf(EnvelopeVaultCrypto);
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
      if (prevHmac === undefined) delete process.env.DEN_VAULT_AUDIT_HMAC_KEY; else process.env.DEN_VAULT_AUDIT_HMAC_KEY = prevHmac;
      if (prevKek === undefined) delete process.env.DEN_VAULT_KEK_PRIMARY; else process.env.DEN_VAULT_KEK_PRIMARY = prevKek;
      if (prevMaster === undefined) delete process.env.RUNTIME_SECRETS_MASTER_KEY; else process.env.RUNTIME_SECRETS_MASTER_KEY = prevMaster;
      if (prevPrevKek === undefined) delete process.env.DEN_VAULT_KEK_PREVIOUS; else process.env.DEN_VAULT_KEK_PREVIOUS = prevPrevKek;
    }

    const openBao = new OpenBaoTransitBackend({
      addr: "https://openbao.example.invalid",
      token: "test-bao-token",
      fetchImpl: async () =>
        new Response(JSON.stringify({ data: { data: { value: "{\"accessToken\":\"secret\"}", aad: "conn_1:v1" } } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });
    expect(await openBao.getSecret("vault://den/connections/conn_1/tokens/v1", "conn_1:v1")).toContain("secret");
    await expect(openBao.getSecret("vault://den/connections/conn_1/tokens/v1", "conn_1:v2")).rejects.toThrow(/AAD/);

    expect(parseImportVaultCliArgs(["--provider", "x", "--file", "/var/run/secrets/tokens.env", "--actor=op_cli"])).toEqual({
      providerId: "x",
      tokensFilePath: "/var/run/secrets/tokens.env",
      actorOpId: "op_cli",
    });
    expect(() => parseImportVaultCliArgs(["--provider", "unknown"])).toThrow(/Unsupported social provider/);
  });

  it("does not overwrite activeTokenVersion when getValidAccessToken races with concurrent refreshConnection", async () => {
    const deps = createInMemoryVaultDeps();
    const { provider } = createFakeXProvider();
    const vault = new SocialVaultService({
      repository: deps.repository,
      secretsBackend: deps.secretsBackend,
      refreshLease: deps.refreshLease,
      providers: [provider],
      now: deps.now,
      featureFlags: { x: true },
      expectedXUserId: "1499432969290792966",
      expectedXHandle: "@steerF0cus",
      configResolver: () => ({
        x: {
          clientId: "x-client-id-123",
          clientSecret: "x-client-secret-topsecret",
          redirectUri: "https://news.example.com/oauth/x/callback",
        },
      }),
    });

    const { authorizationUrl } = await vault.startConnect({ providerId: "x", actorOpId: "op_owner_1" });
    const state = new URL(authorizationUrl).searchParams.get("state") || "";
    await vault.completeCallback({ providerId: "x", code: "ok-code", state, actorOpId: "op_owner_1" });

    // Interleave a concurrent refresh (v1 -> v2) while getValidAccessToken is mid-secret-read.
    const originalGetSecret = deps.secretsBackend.getSecret.bind(deps.secretsBackend);
    let interleaved = false;
    vi.spyOn(deps.secretsBackend, "getSecret").mockImplementation(async (slotRef, aad) => {
      const value = await originalGetSecret(slotRef, aad);
      if (!interleaved && slotRef.endsWith("/tokens/v1")) {
        interleaved = true;
        await vault.refreshConnection({ providerId: "x", actorOpId: "op_worker_2" });
      }
      return value;
    });

    const readRes = await vault.getValidAccessToken({ providerId: "x", actorOpId: "op_worker_1" });
    expect(readRes.tokenVersion).toBe(1);

    // Lost-update guard: activeTokenVersion MUST stay 2 (not overwritten back to 1).
    const connAfterRead = await deps.repository.loadConnection("x");
    expect(connAfterRead?.activeTokenVersion).toBe(2);
    expect(connAfterRead?.lastUsedAt).not.toBeNull();

    // Subsequent CAS refresh (v2 -> v3) must succeed cleanly.
    const nextRefresh = await vault.refreshConnection({ providerId: "x", actorOpId: "op_worker_2" });
    expect(nextRefresh.activeTokenVersion).toBe(3);
  });
});
