import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import express from "express";
import { After, Given, Then, When } from "@cucumber/cucumber";
import { EnvelopeVaultCrypto } from "../../../src/infrastructure/security/envelopeVaultCrypto.js";
import { createSocialVaultRouter } from "../../../src/routes/socialVault.js";
import {
  OAUTH1A_RETIREMENT_CUTOFF_ISO,
  SocialVaultService,
  VaultError,
  verifyVaultAuditChain,
} from "../../../src/services/socialVault/service.js";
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
import type { DenAcceptanceWorld } from "../support/world.js";

const BDD_AUDIT_HMAC_SECRET = "bdd-vault-audit-hmac-secret";

type VaultScenarioContext = {
  server: http.Server;
  baseUrl: string;
  crypto: EnvelopeVaultCrypto;
  service: SocialVaultService;
  secretsMap: Map<string, string>;
  tokenVersions: Map<string, SocialVaultTokenVersionRecord>;
  connections: Map<string, SocialVaultConnectionRecord>;
  audits: SocialVaultAuditRecord[];
  nowMs: number;
  refreshCalls: number;
  revokeCalls: number;
  issuedSecrets: Set<string>;
  lastAuthorizationUrl: string;
  lastProvidersPayload: unknown;
  concurrentWorkerTokens: string[];
  leaseAcquisitions: number;
};

const vaultContexts = new WeakMap<DenAcceptanceWorld, VaultScenarioContext>();

function createVaultTestHarness(): VaultScenarioContext {
  const secretsMap = new Map<string, string>();
  const credentials = new Map<string, SocialVaultCredentialRecord>();
  const connections = new Map<string, SocialVaultConnectionRecord>();
  const tokenVersions = new Map<string, SocialVaultTokenVersionRecord>();
  const pkceAttempts = new Map<
    string,
    {
      stateHash: string;
      provider: string;
      encryptedVerifierRef: string;
      actorOpId: string;
      redirectUri: string;
      expiresAt: Date;
    }
  >();
  const audits: SocialVaultAuditRecord[] = [];
  const activeLeases = new Map<string, { lockToken: string; fencingEpoch: number; expiresAtMs: number }>();
  const issuedSecrets = new Set<string>([
    "bdd-x-access-initial",
    "bdd-x-refresh-initial",
    "bdd-x-access-rotated",
    "bdd-x-refresh-rotated",
  ]);
  let seqCounter = 0;

  const crypto = new EnvelopeVaultCrypto({
    primaryKekRaw: "bdd-vault-kek-0123456789abcdef0123456789abcdef",
    primaryKekVersion: "kek_bdd_v1",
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
      if (!raw) return null;
      return crypto.open(JSON.parse(raw), aadContext);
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
      return [...credentials.values()]
        .filter((rec) => !provider || rec.provider === provider)
        .map((rec) => ({ ...rec }));
    },
    async revokeCredential(credentialId, at) {
      const rec = credentials.get(credentialId);
      if (rec) {
        credentials.set(credentialId, { ...rec, status: "revoked", lastRotatedAt: at });
      }
    },
    async savePkceAttempt(attempt) {
      pkceAttempts.set(attempt.stateHash, { ...attempt });
    },
    async consumePkceAttempt(stateHash, provider, now) {
      const found = pkceAttempts.get(stateHash);
      if (!found || found.provider !== provider || found.expiresAt.getTime() <= now.getTime()) {
        return null;
      }
      pkceAttempts.delete(stateHash);
      return {
        encryptedVerifierRef: found.encryptedVerifierRef,
        actorOpId: found.actorOpId,
        redirectUri: found.redirectUri,
      };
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
      const record = crypto.signAuditRecord(
        { ...entry, seq: seqCounter, prevEntrySha256 },
        BDD_AUDIT_HMAC_SECRET,
      );
      audits.push(record);
      return record;
    },
    async listAudits(limit = 50) {
      return audits.slice(-limit).reverse().map((a) => ({ ...a }));
    },
  };

  const holder: { ctx?: VaultScenarioContext } = {};

  const refreshLease: SocialVaultRefreshLeasePort = {
    async acquire(leaseKey, ownerToken, ttlMs) {
      const nowMs = holder.ctx?.nowMs ?? Date.now();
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
      if (holder.ctx) holder.ctx.leaseAcquisitions += 1;
      return { leaseKey, lockToken: ownerToken, fencingEpoch: nextEpoch };
    },
    async release(leaseKey, ownerToken) {
      const existing = activeLeases.get(leaseKey);
      if (existing && existing.lockToken === ownerToken) {
        activeLeases.set(leaseKey, { ...existing, expiresAtMs: 0 });
      }
    },
  };

  const mockXProvider: SocialAuthProvider = {
    providerId: "x",
    displayName: "X (Twitter)",
    authKind: "oauth2_pkce",
    requiredScopes: ["tweet.read", "tweet.write", "users.read", "media.write", "offline.access"],
    allowedScopes: ["tweet.read", "tweet.write", "users.read", "media.write", "offline.access"],
    budgetPolicy: { testCapUsd: 0.5, totalCapUsd: 2.8, rateLimitPolicyRef: "x_free_v2_monthly" },
    async startConnect(args) {
      const url = new URL("https://x.com/i/oauth2/authorize");
      url.searchParams.set("response_type", "code");
      url.searchParams.set("client_id", args.clientId);
      url.searchParams.set("redirect_uri", args.redirectUri);
      url.searchParams.set("scope", args.scopes.join(" "));
      url.searchParams.set("state", args.state);
      url.searchParams.set("code_challenge", args.codeChallenge);
      url.searchParams.set("code_challenge_method", "S256");
      return url.toString();
    },
    async exchangeCode() {
      return {
        accessToken: "bdd-x-access-initial",
        refreshToken: "bdd-x-refresh-initial",
        expiresInSeconds: 7200,
        scopes: ["tweet.read", "tweet.write", "users.read", "media.write", "offline.access"],
        tokenType: "bearer",
      };
    },
    async refreshToken() {
      if (holder.ctx) holder.ctx.refreshCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 25));
      return {
        accessToken: "bdd-x-access-rotated",
        refreshToken: "bdd-x-refresh-rotated",
        expiresInSeconds: 7200,
        scopes: ["tweet.read", "tweet.write", "users.read", "media.write", "offline.access"],
        tokenType: "bearer",
      };
    },
    async fetchAccountProfile() {
      return { accountId: "1900000001", accountHandle: "@den_bdd_ev" };
    },
    async revokeToken() {
      if (holder.ctx) holder.ctx.revokeCalls += 1;
    },
  };

  const service = new SocialVaultService({
    repository,
    secretsBackend,
    refreshLease,
    providers: [mockXProvider],
    now: () => new Date(holder.ctx?.nowMs ?? Date.parse("2026-12-07T08:00:00.000Z")),
    featureFlags: { x: true },
    configResolver: () => ({
      x: {
        clientId: "bdd-x-client-id",
        redirectUri: "https://example.invalid/oauth/callback",
      },
    }),
  });

  const app = express();
  app.use(express.json());
  app.use(
    "/api",
    createSocialVaultRouter(service, {
      async authorizeAdmin() {
        // Test harness models an authenticated admin session.
      },
      async requireStepUp(req, action) {
        if (req.header("x-passkey-stepup") !== "fresh") {
          throw new VaultError(`Passkey step-up required for ${action}`, "passkey_stepup_required", 403);
        }
        return { actorOpId: "op_bdd_admin" };
      },
    }),
  );

  const server = http.createServer(app);
  const ctx: VaultScenarioContext = {
    server,
    baseUrl: "",
    crypto,
    service,
    secretsMap,
    tokenVersions,
    connections,
    audits,
    nowMs: Date.parse("2026-12-07T08:00:00.000Z"),
    refreshCalls: 0,
    revokeCalls: 0,
    issuedSecrets,
    lastAuthorizationUrl: "",
    lastProvidersPayload: null,
    concurrentWorkerTokens: [],
    leaseAcquisitions: 0,
  };
  holder.ctx = ctx;
  return ctx;
}

async function ensureHarnessStarted(world: DenAcceptanceWorld): Promise<VaultScenarioContext> {
  const existing = vaultContexts.get(world);
  if (existing) return existing;
  const ctx = createVaultTestHarness();
  await new Promise<void>((resolve) => {
    ctx.server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = ctx.server.address() as AddressInfo;
  ctx.baseUrl = `http://127.0.0.1:${addr.port}/api`;
  vaultContexts.set(world, ctx);
  return ctx;
}

After(async function (this: DenAcceptanceWorld) {
  const ctx = vaultContexts.get(this);
  if (ctx) {
    await new Promise<void>((resolve) => ctx.server.close(() => resolve()));
    vaultContexts.delete(this);
  }
});

Given("DEN has phase-0 BDAT approval and publisher defaults to dry-run", async function () {
  const repoRoot = path.resolve(process.cwd(), "..");
  assert.ok(
    fs.existsSync(path.join(repoRoot, "docs/architecture/ADR-0022-5N1K-MEDIA-X-VAULT-PLATFORM.md")),
    "Missing Phase-0 ADR-0022",
  );
  assert.ok(
    fs.existsSync(path.join(repoRoot, "docs/architecture/DEN-95-DATA-DISTRIBUTED-THREAT-MODEL.md")),
    "Missing Phase-0 DEN-95 threat model",
  );
  assert.notEqual(String(process.env.DEN_PUBLISH_DRY_RUN || "true").toLowerCase(), "false");
  assert.ok(OAUTH1A_RETIREMENT_CUTOFF_ISO.startsWith("2027-01-31"));
});

Given("an enrolled operator on the Vault screen", async function (this: DenAcceptanceWorld) {
  const ctx = await ensureHarnessStarted(this);
  const res = await fetch(`${ctx.baseUrl}/vault/providers`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { providers: Array<{ providerId: string; enabled: boolean }> };
  assert.ok(body.providers.some((p) => p.providerId === "x" && p.enabled));
});

When(
  "they choose Connect X, complete passkey step-up, and finish the OAuth 2.0 PKCE flow",
  async function (this: DenAcceptanceWorld) {
    const ctx = await ensureHarnessStarted(this);
    const startRes = await fetch(`${ctx.baseUrl}/vault/providers/x/connect`, {
      method: "POST",
      headers: { "x-passkey-stepup": "fresh" },
    });
    assert.equal(startRes.status, 200);
    const startBody = (await startRes.json()) as { authorizationUrl: string };
    ctx.lastAuthorizationUrl = startBody.authorizationUrl;
    const state = new URL(startBody.authorizationUrl).searchParams.get("state") || "";
    assert.ok(state.length > 10, "Expected PKCE OAuth state parameter");

    const cbRes = await fetch(`${ctx.baseUrl}/vault/providers/x/callback`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-passkey-stepup": "fresh",
      },
      body: JSON.stringify({ code: "bdd-pkce-auth-code", state }),
    });
    assert.equal(cbRes.status, 200);

    // Worker read populates lastUsedAt while preserving secret redaction
    await ctx.service.getValidAccessToken({ providerId: "x", actorOpId: "worker_publish_1" });

    const listRes = await fetch(`${ctx.baseUrl}/vault/providers`);
    assert.equal(listRes.status, 200);
    ctx.lastProvidersPayload = await listRes.json();
  },
);

Then("the connection shows provider, scopes, expiry and last-used", async function (this: DenAcceptanceWorld) {
  const ctx = vaultContexts.get(this);
  assert.ok(ctx);
  const payload = ctx.lastProvidersPayload as {
    providers: Array<{
      providerId: string;
      connection: {
        provider: string;
        status: string;
        scopes: string[];
        accessTokenExpiresAt: string | null;
        lastUsedAt: string | null;
      } | null;
    }>;
  };
  const xProvider = payload.providers.find((p) => p.providerId === "x");
  assert.ok(xProvider?.connection, "Expected X connection projection");
  assert.equal(xProvider.connection.provider, "x");
  assert.equal(xProvider.connection.status, "active");
  assert.ok(xProvider.connection.scopes.includes("tweet.write"));
  assert.ok(xProvider.connection.accessTokenExpiresAt);
  assert.ok(xProvider.connection.lastUsedAt, "Expected lastUsedAt metadata timestamp");
});

Then("access and refresh tokens are never returned by the API or rendered in the UI", async function (this: DenAcceptanceWorld) {
  const ctx = vaultContexts.get(this);
  assert.ok(ctx);
  const serialized = JSON.stringify(ctx.lastProvidersPayload);
  for (const secretValue of ctx.issuedSecrets) {
    assert.equal(serialized.includes(secretValue), false, "Secret leaked in API response");
  }
  const parsed = JSON.parse(serialized) as { providers: Array<{ connection: Record<string, unknown> | null }> };
  const conn = parsed.providers.find((p) => p.connection)?.connection;
  assert.ok(conn);
  assert.equal("accessToken" in conn, false);
  assert.equal("refreshToken" in conn, false);
});

Given("a stored X refresh token", async function (this: DenAcceptanceWorld) {
  const ctx = await ensureHarnessStarted(this);
  const startRes = await fetch(`${ctx.baseUrl}/vault/providers/x/connect`, {
    method: "POST",
    headers: { "x-passkey-stepup": "fresh" },
  });
  const startBody = (await startRes.json()) as { authorizationUrl: string };
  const state = new URL(startBody.authorizationUrl).searchParams.get("state") || "";
  const cbRes = await fetch(`${ctx.baseUrl}/vault/providers/x/callback`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-passkey-stepup": "fresh",
    },
    body: JSON.stringify({ code: "bdd-pkce-auth-code", state }),
  });
  assert.equal(cbRes.status, 200);
  // Advance clock past near-expiry threshold so refresh is required
  ctx.nowMs += 7_150 * 1000;
});

When("concurrent workers need a fresh access token", async function (this: DenAcceptanceWorld) {
  const ctx = await ensureHarnessStarted(this);
  const results = await Promise.all([
    ctx.service.getValidAccessToken({ providerId: "x", actorOpId: "worker_1" }),
    ctx.service.getValidAccessToken({ providerId: "x", actorOpId: "worker_2" }),
    ctx.service.getValidAccessToken({ providerId: "x", actorOpId: "worker_3" }),
  ]);
  ctx.concurrentWorkerTokens = results.map((r) => r.accessToken);
});

Then(
  "a single-flight lock is taken, the access+refresh pair is swapped atomically, the previous token-version is invalidated, and an audit record is written",
  async function (this: DenAcceptanceWorld) {
    const ctx = vaultContexts.get(this);
    assert.ok(ctx);
    assert.equal(ctx.leaseAcquisitions, 1);
    assert.equal(ctx.refreshCalls, 1);
    assert.deepEqual(ctx.concurrentWorkerTokens, [
      "bdd-x-access-rotated",
      "bdd-x-access-rotated",
      "bdd-x-access-rotated",
    ]);
    const conn = ctx.connections.get("x");
    assert.equal(conn?.activeTokenVersion, 2);
    assert.equal(ctx.tokenVersions.get(`${conn!.connectionId}:1`)?.status, "superseded");
    assert.equal(ctx.tokenVersions.get(`${conn!.connectionId}:2`)?.status, "active");
    assert.ok(ctx.audits.some((a) => a.action === "refresh_commit" && a.outcome === "allow"));
    assert.equal(verifyVaultAuditChain(ctx.audits, ctx.crypto, BDD_AUDIT_HMAC_SECRET), true);
  },
);

Given("a connected X account", async function (this: DenAcceptanceWorld) {
  const ctx = await ensureHarnessStarted(this);
  const startRes = await fetch(`${ctx.baseUrl}/vault/providers/x/connect`, {
    method: "POST",
    headers: { "x-passkey-stepup": "fresh" },
  });
  const startBody = (await startRes.json()) as { authorizationUrl: string };
  const state = new URL(startBody.authorizationUrl).searchParams.get("state") || "";
  const cbRes = await fetch(`${ctx.baseUrl}/vault/providers/x/callback`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-passkey-stepup": "fresh",
    },
    body: JSON.stringify({ code: "bdd-pkce-auth-code", state }),
  });
  assert.equal(cbRes.status, 200);
});

When("the operator confirms Revoke after passkey step-up", async function (this: DenAcceptanceWorld) {
  const ctx = await ensureHarnessStarted(this);
  const res = await fetch(`${ctx.baseUrl}/vault/providers/x/connection`, {
    method: "DELETE",
    headers: { "x-passkey-stepup": "fresh" },
  });
  assert.equal(res.status, 200);
});

Then(
  "the remote grant is revoked when supported, local ciphertext and token-versions are shredded or marked revoked, and the connection shows disconnected",
  async function (this: DenAcceptanceWorld) {
    const ctx = vaultContexts.get(this);
    assert.ok(ctx);
    assert.ok(ctx.revokeCalls >= 1, "Expected upstream revoke call");
    const activeTokenSecrets = [...ctx.secretsMap.keys()].filter((k) => k.includes("/tokens/"));
    assert.equal(activeTokenSecrets.length, 0, "Expected encrypted token slots shredded");
    for (const tv of ctx.tokenVersions.values()) {
      assert.equal(tv.status, "revoked");
    }
    const listRes = await fetch(`${ctx.baseUrl}/vault/providers`);
    const body = (await listRes.json()) as {
      providers: Array<{ providerId: string; connection: { status: string } | null }>;
    };
    const xConn = body.providers.find((p) => p.providerId === "x")?.connection;
    assert.equal(xConn?.status, "revoked");
  },
);
