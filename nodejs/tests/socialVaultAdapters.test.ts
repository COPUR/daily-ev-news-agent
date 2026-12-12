import { generateKeyPairSync, randomBytes } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EnvelopeVaultCrypto } from "../src/infrastructure/security/envelopeVaultCrypto.js";
import { XSocialAuthProvider } from "../src/infrastructure/x/xSocialProvider.js";

function leanQuery<T>(value: T) {
  return {
    lean: vi.fn(async () => value),
    sort: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(),
  };
}

describe("DEN-97 Social Vault adapters, composition, and route auth", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) {
        delete process.env[key];
      }
    }
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    vi.doUnmock("../src/infrastructure/mongodb/connection.js");
    vi.doUnmock("../src/services/platformAdmin/index.js");
    vi.doUnmock("../src/services/internalAuthBoundary.js");
    vi.unstubAllGlobals();
  });

  it("XSocialAuthProvider builds PKCE URLs, delegates exchanges, formats handles, and revokes tokens", async () => {
    const xdkStub = {
      authorizationUrl: vi.fn(async (a: { state: string }) => `https://x.com/i/oauth2/authorize?state=${a.state}&from=xdk`),
      exchangeCode: vi.fn(async () => ({
        accessToken: "acc-1",
        refreshToken: "ref-1",
        tokenType: "bearer",
        scopes: ["tweet.read", "tweet.write", "users.read", "offline.access"],
        expiresInSeconds: 7200,
      })),
      refreshAccessToken: vi.fn(async () => ({
        accessToken: "acc-2",
        refreshToken: "ref-2",
        tokenType: "bearer",
        scopes: ["tweet.read", "tweet.write", "users.read", "offline.access"],
        expiresInSeconds: 7200,
      })),
      getMe: vi
        .fn()
        .mockResolvedValueOnce({ id: "u-1", username: "steerF0cus" })
        .mockResolvedValueOnce({ id: "u-2", username: "@steerF0cus" }),
    };

    const provider = new XSocialAuthProvider(xdkStub as any);
    const urlWithVerifier = await provider.startConnect({
      clientId: "cid",
      redirectUri: "http://127.0.0.1:8000/cb",
      scopes: provider.requiredScopes,
      state: "st-1",
      codeChallenge: "cc-1",
      codeVerifier: "cv-1",
    });
    expect(urlWithVerifier).toContain("from=xdk");

    const urlFallback = await provider.startConnect({
      clientId: "cid",
      redirectUri: "http://127.0.0.1:8000/cb",
      scopes: provider.requiredScopes,
      state: "st-2",
      codeChallenge: "",
    });
    const parsed = new URL(urlFallback);
    expect(parsed.searchParams.get("client_id")).toBe("cid");
    expect(parsed.searchParams.get("code_challenge_method")).toBe("S256");
    expect(parsed.searchParams.get("code_challenge")).toBeTruthy();

    const exchanged = await provider.exchangeCode({
      clientId: "cid",
      redirectUri: "http://127.0.0.1:8000/cb",
      code: "code-1",
      codeVerifier: "cv-1",
      scopes: provider.requiredScopes,
    });
    expect(exchanged.accessToken).toBe("acc-1");

    const refreshed = await provider.refreshToken({
      clientId: "cid",
      redirectUri: "http://127.0.0.1:8000/cb",
      refreshToken: "ref-1",
      scopes: provider.requiredScopes,
    });
    expect(refreshed.accessToken).toBe("acc-2");

    expect(await provider.fetchAccountProfile("acc-1")).toEqual({
      accountId: "u-1",
      accountHandle: "@steerF0cus",
    });
    expect(await provider.fetchAccountProfile("acc-2")).toEqual({
      accountId: "u-2",
      accountHandle: "@steerF0cus",
    });

    const fetchMock = vi.fn(async () => new Response("", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await provider.revokeToken({
      clientId: "cid",
      clientSecret: "csec",
      redirectUri: "http://127.0.0.1:8000/cb",
      token: "tok-rev",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, firstInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect((firstInit.headers as Record<string, string>).Authorization).toMatch(/^Basic /);

    await provider.revokeToken({
      clientId: "cid",
      redirectUri: "http://127.0.0.1:8000/cb",
      token: "tok-rev-public",
    });
    const [, secondInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect((secondInit.headers as Record<string, string>).Authorization).toBeUndefined();
  });

  it("MongoEnvelopeSecretsBackend and MongooseSocialVaultRefreshLease interact with models and fail safely on contention", async () => {
    const models = await import("../src/infrastructure/mongodb/models.js");
    const {
      MongoEnvelopeSecretsBackend,
      MongooseSocialVaultRefreshLease,
    } = await import("../src/infrastructure/mongodb/socialVaultRepository.js");

    const kek = randomBytes(32).toString("base64");
    const crypto = new EnvelopeVaultCrypto({ primaryKekRaw: kek, primaryKekVersion: "kek-v1" });
    const stored = new Map<string, any>();

    vi.spyOn(models.VaultSecretEnvelopeModel, "updateOne").mockImplementation((async (
      filter: { _id: string },
      update: { $set: { envelope: any } },
    ) => {
      stored.set(filter._id, update.$set.envelope);
      return { modifiedCount: 1 } as any;
    }) as any);
    vi.spyOn(models.VaultSecretEnvelopeModel, "findById").mockImplementation(((id: string) =>
      leanQuery(stored.has(id) ? { envelope: stored.get(id) } : null)) as any);
    vi.spyOn(models.VaultSecretEnvelopeModel, "deleteOne").mockImplementation((async (filter: { _id: string }) => {
      stored.delete(filter._id);
      return { deletedCount: 1 } as any;
    }) as any);

    const backend = new MongoEnvelopeSecretsBackend(() => crypto);
    const putRes = await backend.putSecret("slot/x/1", "{\"accessToken\":\"sec-1\"}", "x:conn-1:v1");
    expect(putRes).toMatchObject({ slotRef: "slot/x/1", kekVersion: "kek-v1" });
    expect(await backend.getSecret("slot/x/1", "x:conn-1:v1")).toBe("{\"accessToken\":\"sec-1\"}");
    expect(await backend.getSecret("slot/missing", "x:conn-1:v1")).toBeNull();
    await backend.shredSecret("slot/x/1");
    expect(await backend.getSecret("slot/x/1", "x:conn-1:v1")).toBeNull();

    const leasePort = new MongooseSocialVaultRefreshLease();
    const findOneAndUpdateSpy = vi
      .spyOn(models.RuntimeLeaseModel, "findOneAndUpdate")
      .mockReturnValueOnce(leanQuery({ lockToken: "lease_tok_1", fencingEpoch: 4 }) as any)
      .mockReturnValueOnce(leanQuery({ lockToken: "other_tok", fencingEpoch: 5 }) as any)
      .mockImplementationOnce((() => {
        throw new Error("duplicate lease key");
      }) as any);
    const releaseSpy = vi
      .spyOn(models.RuntimeLeaseModel, "updateOne")
      .mockRejectedValueOnce(new Error("release best effort"))
      .mockResolvedValueOnce({ modifiedCount: 1 } as any);

    const acquired = await leasePort.acquire("vault:refresh:c1", "lease_tok_1", 10_000);
    expect(acquired).toEqual({ leaseKey: "vault:refresh:c1", lockToken: "lease_tok_1", fencingEpoch: 4 });
    expect(await leasePort.acquire("vault:refresh:c1", "lease_tok_1", 10_000)).toBeNull();
    expect(await leasePort.acquire("vault:refresh:c1", "lease_tok_1", 10_000)).toBeNull();
    expect(findOneAndUpdateSpy).toHaveBeenCalledTimes(3);

    await expect(leasePort.release("vault:refresh:c1", "lease_tok_1")).resolves.toBeUndefined();
    await expect(leasePort.release("vault:refresh:c1", "lease_tok_1")).resolves.toBeUndefined();
    expect(releaseSpy).toHaveBeenCalledTimes(2);
  });

  it("MongooseSocialVaultRepository executes CRUD, CAS transaction guards, revocation, and hash-chained audit retries", async () => {
    const withMongoTransaction = vi.fn(async (work: (s: unknown) => Promise<unknown>) => work({ id: "tx-1" }));
    vi.doMock("../src/infrastructure/mongodb/connection.js", () => ({ withMongoTransaction }));

    const models = await import("../src/infrastructure/mongodb/models.js");
    const { MongooseSocialVaultRepository } = await import("../src/infrastructure/mongodb/socialVaultRepository.js");

    const kek = randomBytes(32).toString("base64");
    const hmacKey = randomBytes(32).toString("hex");
    const crypto = new EnvelopeVaultCrypto({ primaryKekRaw: kek, primaryKekVersion: "kek-v1" });
    const repo = new MongooseSocialVaultRepository(() => crypto, hmacKey);

    const now = new Date("2026-12-11T10:00:00.000Z");
    const credUpdateSpy = vi.spyOn(models.VaultCredentialModel, "updateOne").mockResolvedValue({ modifiedCount: 1 } as any);
    vi.spyOn(models.VaultCredentialModel, "findOne").mockReturnValueOnce(leanQuery({
      _id: "cred-1",
      provider: "x",
      authProtocol: "oauth2_pkce",
      clientKind: "confidential",
      secretBackendRef: "vault://x/1",
      dekKeyId: "dek-1",
      kekVersion: "kek-v1",
      status: "active",
      retireBy: null,
      budgetPolicyRef: "x_free",
      rateLimitPolicyRef: "rl_1",
      lastRotatedAt: now,
    }) as any).mockReturnValueOnce(leanQuery(null) as any);
    vi.spyOn(models.VaultCredentialModel, "find").mockReturnValue(leanQuery([{
      _id: "cred-1",
      provider: "x",
      authProtocol: "oauth2_pkce",
      clientKind: "public",
      secretBackendRef: "vault://x/1",
      dekKeyId: "dek-1",
      kekVersion: "kek-v1",
      status: "active",
      retireBy: "2026-10-15T00:00:00.000Z",
      budgetPolicyRef: "x_free",
      rateLimitPolicyRef: "rl_1",
      lastRotatedAt: now,
    }]) as any);

    await repo.upsertCredential({
      credentialId: "cred-1",
      provider: "x",
      authProtocol: "oauth2_pkce",
      clientKind: "confidential",
      secretBackendRef: "vault://x/1",
      dekKeyId: "dek-1",
      kekVersion: "kek-v1",
      status: "active",
      retireBy: null,
      budgetPolicyRef: "x_free",
      rateLimitPolicyRef: "rl_1",
      lastRotatedAt: now,
    });
    expect((await repo.findCredential("x"))?.credentialId).toBe("cred-1");
    expect(await repo.findCredential("youtube")).toBeNull();
    expect(await repo.listCredentials("x")).toHaveLength(1);
    expect(await repo.listCredentials()).toHaveLength(1);
    await repo.revokeCredential("cred-1", now);
    expect(credUpdateSpy).toHaveBeenCalledTimes(2);

    vi.spyOn(models.OAuthPkceAttemptModel, "updateOne").mockResolvedValue({ modifiedCount: 1 } as any);
    vi.spyOn(models.OAuthPkceAttemptModel, "findOneAndDelete")
      .mockReturnValueOnce(leanQuery({
        encryptedVerifierRef: "ref-v",
        actorOpId: "op_1",
        redirectUri: "http://127.0.0.1:8000/cb",
      }) as any)
      .mockReturnValueOnce(leanQuery(null) as any);

    await repo.savePkceAttempt({
      stateHash: "sh-1",
      provider: "x",
      encryptedVerifierRef: "ref-v",
      actorOpId: "op_1",
      redirectUri: "http://127.0.0.1:8000/cb",
      expiresAt: now,
    });
    expect(await repo.consumePkceAttempt("sh-1", "x", now)).toEqual({
      encryptedVerifierRef: "ref-v",
      actorOpId: "op_1",
      redirectUri: "http://127.0.0.1:8000/cb",
    });
    expect(await repo.consumePkceAttempt("sh-1", "x", now)).toBeNull();

    vi.spyOn(models.SocialConnectionModel, "findOne")
      .mockReturnValueOnce(leanQuery(null) as any)
      .mockReturnValueOnce(leanQuery({
        _id: "conn-1",
        provider: "x",
        featureEnabled: true,
        credentialId: "cred-1",
        accountExternalId: "u-1",
        accountHandle: "@steerF0cus",
        status: "active",
        scopes: ["tweet.read"],
        tokenType: "bearer",
        activeTokenVersion: 1,
        accessTokenExpiresAt: now,
        refreshTokenExpiresAt: null,
        lastUsedAt: null,
        refreshedAt: now,
        budgetCapMicroUsd: 500000,
        rateLimitPolicyRef: "rl_1",
      }) as any);
    const connUpdateSpy = vi.spyOn(models.SocialConnectionModel, "updateOne").mockResolvedValue({ modifiedCount: 1 } as any);
    expect(await repo.loadConnection("x")).toBeNull();
    const loaded = await repo.loadConnection("x");
    expect(loaded?.accountHandle).toBe("@steerF0cus");
    await repo.ensureConnectionInitialized(loaded!);
    expect(connUpdateSpy).toHaveBeenCalledWith(
      { _id: loaded!.connectionId },
      expect.objectContaining({ $setOnInsert: expect.objectContaining({ provider: "x", activeTokenVersion: 1 }) }),
      { upsert: true },
    );
    await repo.touchConnectionLastUsed(loaded!.connectionId, now);
    expect(connUpdateSpy).toHaveBeenCalledWith(
      { _id: loaded!.connectionId },
      { $set: { lastUsedAt: now } },
    );
    await repo.upsertConnection(loaded!);

    vi.spyOn(models.VaultTokenVersionModel, "create").mockResolvedValue({} as any);
    vi.spyOn(models.VaultTokenVersionModel, "find").mockReturnValue(leanQuery([{
      _id: "tv-1",
      connectionId: "conn-1",
      provider: "x",
      tokenVersion: 1,
      status: "active",
      secretBackendRef: "slot/1",
      dekKeyId: "dek-1",
      kekVersion: "kek-v1",
      scopes: ["tweet.read"],
      issuedAt: now,
      accessTokenExpiresAt: now,
      refreshTokenExpiresAt: null,
      supersededAt: null,
      supersededByVersion: null,
      graceExpiresAt: null,
      leaseFencingToken: "lease_1",
      importedFrom: null,
    }]) as any);

    const tv2 = {
      tokenVersionId: "tv-2",
      connectionId: "conn-1",
      provider: "x" as const,
      tokenVersion: 2,
      status: "staged" as const,
      secretBackendRef: "slot/2",
      dekKeyId: "dek-2",
      kekVersion: "kek-v1",
      scopes: ["tweet.read", "tweet.write"],
      issuedAt: now,
      accessTokenExpiresAt: now,
      refreshTokenExpiresAt: null,
      supersededAt: null,
      supersededByVersion: null,
      graceExpiresAt: now,
      leaseFencingToken: "lease_1",
    };
    await repo.saveTokenVersion(tv2);
    expect(await repo.listTokenVersions("conn-1")).toHaveLength(1);

    // CAS happy path
    vi.spyOn(models.RuntimeLeaseModel, "findOne").mockReturnValue(leanQuery({ _id: "lease-doc" }) as any);
    const tvUpdateSpy = vi.spyOn(models.VaultTokenVersionModel, "updateOne").mockResolvedValue({ modifiedCount: 1 } as any);
    vi.spyOn(models.VaultTokenVersionModel, "updateMany").mockResolvedValue({ modifiedCount: 1 } as any);

    const swapped = await repo.compareAndSwapActiveTokenVersion({
      provider: "x",
      connectionId: "conn-1",
      expectedCurrentVersion: 1,
      nextVersion: tv2,
      leaseLockToken: "lease_1",
      now,
    });
    expect(swapped).toBe(true);

    // CAS aborts when lease missing
    vi.spyOn(models.RuntimeLeaseModel, "findOne").mockReturnValueOnce(leanQuery(null) as any);
    expect(await repo.compareAndSwapActiveTokenVersion({
      provider: "x",
      connectionId: "conn-1",
      expectedCurrentVersion: 1,
      nextVersion: tv2,
      leaseLockToken: "lease_1",
      now,
    })).toBe(false);

    // CAS aborts on connection mismatch, supersede mismatch, activate mismatch
    connUpdateSpy.mockResolvedValueOnce({ modifiedCount: 0 } as any);
    expect(await repo.compareAndSwapActiveTokenVersion({
      provider: "x",
      connectionId: "conn-1",
      expectedCurrentVersion: 0,
      nextVersion: tv2,
      leaseLockToken: "import_boot",
      now,
    })).toBe(false);

    tvUpdateSpy.mockResolvedValueOnce({ modifiedCount: 0 } as any);
    expect(await repo.compareAndSwapActiveTokenVersion({
      provider: "x",
      connectionId: "conn-1",
      expectedCurrentVersion: 1,
      nextVersion: tv2,
      leaseLockToken: "import_boot",
      now,
    })).toBe(false);

    tvUpdateSpy
      .mockResolvedValueOnce({ modifiedCount: 1 } as any)
      .mockResolvedValueOnce({ modifiedCount: 0 } as any);
    expect(await repo.compareAndSwapActiveTokenVersion({
      provider: "x",
      connectionId: "conn-1",
      expectedCurrentVersion: 1,
      nextVersion: tv2,
      leaseLockToken: "import_boot",
      now,
    })).toBe(false);

    // Non-abort error bubbles up
    connUpdateSpy.mockRejectedValueOnce(new Error("db connection lost"));
    await expect(repo.compareAndSwapActiveTokenVersion({
      provider: "x",
      connectionId: "conn-1",
      expectedCurrentVersion: 0,
      nextVersion: tv2,
      leaseLockToken: "import_boot",
      now,
    })).rejects.toThrow("db connection lost");

    await repo.markReauthRequiredAndRevoke({
      provider: "x",
      connectionId: "conn-1",
      nextStatus: "reauth_required",
      tokenStatus: "compromised",
      now,
    });

    // Audit hash-chaining + retry on duplicate key (code 11000)
    vi.spyOn(models.VaultAuditLogModel, "findOne").mockReturnValue(leanQuery({
      seq: 3,
      entrySha256: "abc123",
    }) as any);
    const auditCreateSpy = vi.spyOn(models.VaultAuditLogModel, "create")
      .mockRejectedValueOnce(Object.assign(new Error("dup seq"), { code: 11000 }))
      .mockResolvedValueOnce([] as any);

    const written = await repo.appendAudit({
      auditId: "aud-4",
      occurredAt: now,
      actorOpId: "op_ali",
      actorAuthMethod: "passkey_stepup",
      action: "connect",
      provider: "x",
      connectionId: "conn-1",
      credentialId: "cred-1",
      tokenVersion: 2,
      outcome: "success",
      reasonCode: "ok",
      correlationId: "corr-4",
    });
    expect(auditCreateSpy).toHaveBeenCalledTimes(2);
    expect(written.seq).toBe(4);
    expect(written.prevEntrySha256).toBe("abc123");

    vi.spyOn(models.VaultAuditLogModel, "find").mockReturnValue(leanQuery([{ ...written, _id: written.auditId }]) as any);
    const audits = await repo.listAudits(999);
    expect(audits).toHaveLength(1);
    expect(audits[0].auditId).toBe("aud-4");
    expect(await repo.listAudits(Number.NaN)).toHaveLength(1);
  });

  it("socialVaultService composition handles envelope and openbao backends + feature flags", async () => {
    process.env.VAULT_BACKEND = "openbao";
    process.env.OPENBAO_ADDR = "http://127.0.0.1:8200";
    process.env.OPENBAO_TOKEN = "test-bao-token";
    process.env.SOCIAL_PROVIDER_X_ENABLED = "true";
    process.env.SOCIAL_PROVIDER_YOUTUBE_ENABLED = "true";

    const mod = await import("../src/services/socialVault/index.js");
    const svc = mod.socialVaultService();
    expect(mod.socialVaultService()).toBe(svc);
    expect(mod.ALL_SOCIAL_PROVIDERS.length).toBeGreaterThanOrEqual(10);
  });

  it("createSocialVaultRouter enforces default passkey step-up freshness, input validation, and no-store headers", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    process.env.INTERNAL_AUTH_ENABLED = "true";
    process.env.INTERNAL_AUTH_USERNAME = "admin";
    process.env.INTERNAL_AUTH_PASSWORD = "pw";
    process.env.INTERNAL_AUTH_JWT_PRIVATE_KEY_PEM = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    process.env.INTERNAL_AUTH_JWT_PUBLIC_KEY_PEM = publicKey.export({ format: "pem", type: "spki" }).toString();
    process.env.VAULT_STEPUP_FRESHNESS_SECONDS = "120";

    const fakeService = {
      listProviders: vi.fn(async () => [{ providerId: "x", status: "disconnected" }]),
      startConnect: vi.fn(async () => ({ providerId: "x", authorizationUrl: "https://x.com/i/oauth2/authorize" })),
      completeCallback: vi.fn(async () => ({ providerId: "x", status: "active" })),
      refreshConnection: vi.fn(async () => ({ providerId: "x", tokenVersion: 2 })),
      revokeConnection: vi.fn(async () => ({ providerId: "x", status: "disconnected" })),
      listAuditEntries: vi.fn(async () => [{ auditId: "aud-1" }]),
    };

    const authorizeSecretAdminAccess = vi.fn(async () => {});
    const authorizeRequest = vi.fn();
    vi.doMock("../src/services/platformAdmin/index.js", () => ({
      platformAdminService: () => ({ authorizeSecretAdminAccess }),
    }));
    vi.doMock("../src/services/internalAuthBoundary.js", () => ({
      internalAuthBoundary: () => ({ authorizeRequest }),
    }));

    const { createSocialVaultRouter } = await import("../src/routes/socialVault.js");
    const app = express();
    app.use(express.json());
    app.use(createSocialVaultRouter(fakeService as any));

    await request(app).get("/vault/providers").expect(200).expect("Cache-Control", "no-store");
    await request(app).get("/vault/audits?limit=10").expect(200);

    // Rejects non-passkey session
    authorizeRequest.mockResolvedValueOnce({
      username: "admin",
      authenticationMethod: "password",
      issuedAt: new Date().toISOString(),
    });
    await request(app).post("/vault/providers/x/connect").expect(403).expect(({ body }) => {
      expect(body.code).toBe("passkey_stepup_required");
    });

    // Rejects stale passkey session (>120s)
    authorizeRequest.mockResolvedValueOnce({
      username: "admin",
      authenticationMethod: "passkey",
      issuedAt: new Date(Date.now() - 600_000).toISOString(),
    });
    await request(app).post("/vault/providers/x/connect").expect(403).expect(({ body }) => {
      expect(body.code).toBe("passkey_stepup_required");
    });

    // Fresh passkey allows connect, callback validation, refresh, and revoke
    authorizeRequest.mockResolvedValue({
      username: "admin",
      authenticationMethod: "passkey",
      issuedAt: new Date().toISOString(),
    });
    await request(app).post("/vault/providers/x/connect").expect(200);
    await request(app).post("/vault/providers/not_a_provider/connect").expect(404);
    await request(app).post("/vault/providers/x/callback").send({ code: "only-code" }).expect(400);
    await request(app).post("/vault/providers/x/callback").send({ code: "c", state: "s" }).expect(200);
    await request(app).post("/vault/providers/x/refresh").expect(200);
    await request(app).delete("/vault/providers/x/connection").expect(200);

    fakeService.listAuditEntries.mockRejectedValueOnce(new Error("audit read failed"));
    const auditErrRes = await request(app).get("/vault/audits");
    expect(auditErrRes.status, JSON.stringify(auditErrRes.body)).toBe(400);
    fakeService.listProviders.mockRejectedValueOnce(new Error("providers unavailable"));
    await request(app).get("/vault/providers").expect(400);
    fakeService.refreshConnection.mockRejectedValueOnce(new Error("refresh lock busy"));
    await request(app).post("/vault/providers/x/refresh").expect(400);
    fakeService.revokeConnection.mockRejectedValueOnce(new Error("revoke failed"));
    await request(app).delete("/vault/providers/x/connection").expect(400);
  });
});
