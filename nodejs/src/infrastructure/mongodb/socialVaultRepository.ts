import {
  OAuthPkceAttemptModel,
  RuntimeLeaseModel,
  SocialConnectionModel,
  VaultAuditLogModel,
  VaultCredentialModel,
  VaultSecretEnvelopeModel,
  VaultTokenVersionModel,
} from "./models.js";
import { withMongoTransaction } from "./connection.js";
import {
  EnvelopeVaultCrypto,
  resolveVaultAuditHmacKeyFromEnv,
  resolveVaultCryptoFromEnv,
} from "../security/envelopeVaultCrypto.js";
import type {
  SealedEnvelope,
  SecretsBackendPort,
  SocialProviderId,
  SocialVaultAuditRecord,
  SocialVaultConnectionRecord,
  SocialVaultCredentialRecord,
  SocialVaultRefreshLease,
  SocialVaultRefreshLeasePort,
  SocialVaultRepositoryPort,
  SocialVaultTokenVersionRecord,
} from "../../services/socialVault/ports.js";

export class MongoEnvelopeSecretsBackend implements SecretsBackendPort {
  readonly kind = "envelope-aes-gcm" as const;

  constructor(
    private readonly resolveCrypto: () => EnvelopeVaultCrypto = () => resolveVaultCryptoFromEnv(true),
  ) {}

  async putSecret(slotRef: string, plaintextJson: string, aadContext: string) {
    const crypto = this.resolveCrypto();
    const sealed = crypto.seal(plaintextJson, aadContext);
    await VaultSecretEnvelopeModel.updateOne(
      { _id: slotRef },
      { $set: { envelope: sealed } },
      { upsert: true },
    );
    return {
      slotRef,
      dekKeyId: sealed.dekKeyId,
      kekVersion: sealed.kekVersion,
    };
  }

  async getSecret(slotRef: string, aadContext: string): Promise<string | null> {
    const row = (await VaultSecretEnvelopeModel.findById(slotRef).lean()) as
      | { envelope?: SealedEnvelope }
      | null;
    if (!row?.envelope) return null;
    return this.resolveCrypto().open(row.envelope, aadContext);
  }

  async shredSecret(slotRef: string): Promise<void> {
    await VaultSecretEnvelopeModel.deleteOne({ _id: slotRef });
  }
}

export class MongooseSocialVaultRefreshLease implements SocialVaultRefreshLeasePort {
  async acquire(
    leaseKey: string,
    ownerToken: string,
    ttlMs: number,
  ): Promise<SocialVaultRefreshLease | null> {
    const now = new Date();
    const expiresAt = new Date(now.getTime() + Math.max(1_000, ttlMs));
    try {
      const doc = (await RuntimeLeaseModel.findOneAndUpdate(
        {
          name: leaseKey,
          $or: [{ expiresAt: { $lte: now } }, { lockToken: ownerToken }],
        },
        {
          $setOnInsert: { name: leaseKey, acquiredAt: now },
          $set: { ownerId: "social-vault", lockToken: ownerToken, expiresAt, updatedAt: now },
          $inc: { fencingEpoch: 1 },
        },
        { upsert: true, new: true },
      ).lean()) as { lockToken?: string; fencingEpoch?: number } | null;

      if (!doc || doc.lockToken !== ownerToken) return null;
      return {
        leaseKey,
        lockToken: ownerToken,
        fencingEpoch: Number(doc.fencingEpoch || 1),
      };
    } catch {
      return null;
    }
  }

  async release(leaseKey: string, ownerToken: string): Promise<void> {
    await RuntimeLeaseModel.updateOne(
      { name: leaseKey, lockToken: ownerToken },
      { $set: { expiresAt: new Date(0), updatedAt: new Date() } },
    ).catch(() => {});
  }
}

class AbortCasTransactionError extends Error {
  constructor() {
    super("CAS transaction aborted due to concurrent mutation or missing lease");
  }
}

export class MongooseSocialVaultRepository implements SocialVaultRepositoryPort {
  private readonly explicitHmacKey?: string;

  constructor(
    private readonly resolveCrypto: () => EnvelopeVaultCrypto = () => resolveVaultCryptoFromEnv(true),
    hmacKey?: string,
  ) {
    this.explicitHmacKey = hmacKey;
  }

  private resolveHmacKey(): string {
    return this.explicitHmacKey ?? resolveVaultAuditHmacKeyFromEnv();
  }

  async upsertCredential(rec: SocialVaultCredentialRecord): Promise<void> {
    await VaultCredentialModel.updateOne(
      { _id: rec.credentialId },
      {
        $set: {
          provider: rec.provider,
          authProtocol: rec.authProtocol,
          clientKind: rec.clientKind,
          secretBackendRef: rec.secretBackendRef,
          dekKeyId: rec.dekKeyId,
          kekVersion: rec.kekVersion,
          status: rec.status,
          retireBy: rec.retireBy,
          budgetPolicyRef: rec.budgetPolicyRef,
          rateLimitPolicyRef: rec.rateLimitPolicyRef,
          lastRotatedAt: rec.lastRotatedAt,
        },
      },
      { upsert: true },
    );
  }

  async findCredential(provider: SocialProviderId): Promise<SocialVaultCredentialRecord | null> {
    const doc = (await VaultCredentialModel.findOne({
      provider,
      status: { $ne: "revoked" },
    })
      .sort({ status: 1, lastRotatedAt: -1 })
      .lean()) as Record<string, any> | null;
    return doc ? this.mapCredential(doc) : null;
  }

  async listCredentials(provider?: SocialProviderId): Promise<SocialVaultCredentialRecord[]> {
    const filter = provider ? { provider } : {};
    const docs = (await VaultCredentialModel.find(filter).lean()) as Array<Record<string, any>>;
    return docs.map((d) => this.mapCredential(d));
  }

  async revokeCredential(credentialId: string, at: Date): Promise<void> {
    await VaultCredentialModel.updateOne(
      { _id: credentialId },
      { $set: { status: "revoked", lastRotatedAt: at } },
    );
  }

  async savePkceAttempt(attempt: {
    stateHash: string;
    provider: SocialProviderId;
    encryptedVerifierRef: string;
    actorOpId: string;
    redirectUri: string;
    expiresAt: Date;
  }): Promise<void> {
    await OAuthPkceAttemptModel.updateOne(
      { _id: attempt.stateHash },
      {
        $set: {
          provider: attempt.provider,
          encryptedVerifierRef: attempt.encryptedVerifierRef,
          actorOpId: attempt.actorOpId,
          redirectUri: attempt.redirectUri,
          expiresAt: attempt.expiresAt,
        },
      },
      { upsert: true },
    );
  }

  async consumePkceAttempt(stateHash: string, provider: SocialProviderId, now: Date) {
    const row = (await OAuthPkceAttemptModel.findOneAndDelete({
      _id: stateHash,
      provider,
      expiresAt: { $gt: now },
    }).lean()) as Record<string, any> | null;
    if (!row) return null;
    return {
      encryptedVerifierRef: String(row.encryptedVerifierRef),
      actorOpId: String(row.actorOpId),
      redirectUri: String(row.redirectUri),
    };
  }

  async loadConnection(provider: SocialProviderId): Promise<SocialVaultConnectionRecord | null> {
    const doc = (await SocialConnectionModel.findOne({ provider }).lean()) as
      | Record<string, any>
      | null;
    if (!doc) return null;
    return {
      connectionId: String(doc._id),
      provider: doc.provider as SocialProviderId,
      featureEnabled: Boolean(doc.featureEnabled),
      credentialId: String(doc.credentialId),
      accountExternalId: String(doc.accountExternalId),
      accountHandle: String(doc.accountHandle),
      status: doc.status,
      scopes: Array.isArray(doc.scopes) ? doc.scopes.map(String) : [],
      tokenType: String(doc.tokenType || "bearer"),
      activeTokenVersion: Number(doc.activeTokenVersion || 0),
      accessTokenExpiresAt: doc.accessTokenExpiresAt ? new Date(doc.accessTokenExpiresAt) : null,
      refreshTokenExpiresAt: doc.refreshTokenExpiresAt ? new Date(doc.refreshTokenExpiresAt) : null,
      lastUsedAt: doc.lastUsedAt ? new Date(doc.lastUsedAt) : null,
      refreshedAt: doc.refreshedAt ? new Date(doc.refreshedAt) : null,
      budgetCapMicroUsd: Number(doc.budgetCapMicroUsd || 0),
      rateLimitPolicyRef: String(doc.rateLimitPolicyRef || ""),
    };
  }

  async ensureConnectionInitialized(rec: SocialVaultConnectionRecord): Promise<void> {
    await SocialConnectionModel.updateOne(
      { _id: rec.connectionId },
      {
        $setOnInsert: {
          _id: rec.connectionId,
          provider: rec.provider,
          featureEnabled: rec.featureEnabled,
          credentialId: rec.credentialId,
          accountExternalId: rec.accountExternalId,
          accountHandle: rec.accountHandle,
          status: rec.status,
          scopes: rec.scopes,
          tokenType: rec.tokenType,
          activeTokenVersion: rec.activeTokenVersion,
          accessTokenExpiresAt: rec.accessTokenExpiresAt,
          refreshTokenExpiresAt: rec.refreshTokenExpiresAt,
          lastUsedAt: rec.lastUsedAt,
          refreshedAt: rec.refreshedAt,
          budgetCapMicroUsd: rec.budgetCapMicroUsd,
          rateLimitPolicyRef: rec.rateLimitPolicyRef,
        },
      },
      { upsert: true },
    );
  }

  async touchConnectionLastUsed(connectionId: string, at: Date): Promise<void> {
    await SocialConnectionModel.updateOne(
      { _id: connectionId },
      { $set: { lastUsedAt: at } },
    );
  }

  async upsertConnection(rec: SocialVaultConnectionRecord): Promise<void> {
    await SocialConnectionModel.updateOne(
      { _id: rec.connectionId },
      {
        $set: {
          provider: rec.provider,
          featureEnabled: rec.featureEnabled,
          credentialId: rec.credentialId,
          accountExternalId: rec.accountExternalId,
          accountHandle: rec.accountHandle,
          status: rec.status,
          scopes: rec.scopes,
          tokenType: rec.tokenType,
          activeTokenVersion: rec.activeTokenVersion,
          accessTokenExpiresAt: rec.accessTokenExpiresAt,
          refreshTokenExpiresAt: rec.refreshTokenExpiresAt,
          lastUsedAt: rec.lastUsedAt,
          refreshedAt: rec.refreshedAt,
          budgetCapMicroUsd: rec.budgetCapMicroUsd,
          rateLimitPolicyRef: rec.rateLimitPolicyRef,
        },
      },
      { upsert: true },
    );
  }

  async saveTokenVersion(rec: SocialVaultTokenVersionRecord): Promise<void> {
    await VaultTokenVersionModel.create({
      _id: rec.tokenVersionId,
      connectionId: rec.connectionId,
      provider: rec.provider,
      tokenVersion: rec.tokenVersion,
      status: rec.status,
      secretBackendRef: rec.secretBackendRef,
      dekKeyId: rec.dekKeyId,
      kekVersion: rec.kekVersion,
      scopes: rec.scopes,
      issuedAt: rec.issuedAt,
      accessTokenExpiresAt: rec.accessTokenExpiresAt,
      refreshTokenExpiresAt: rec.refreshTokenExpiresAt,
      supersededAt: rec.supersededAt,
      supersededByVersion: rec.supersededByVersion,
      graceExpiresAt: rec.graceExpiresAt,
      leaseFencingToken: rec.leaseFencingToken,
      importedFrom: rec.importedFrom,
    });
  }

  async listTokenVersions(connectionId: string): Promise<SocialVaultTokenVersionRecord[]> {
    const docs = (await VaultTokenVersionModel.find({ connectionId })
      .sort({ tokenVersion: 1 })
      .lean()) as Array<Record<string, any>>;
    return docs.map((d) => ({
      tokenVersionId: String(d._id),
      connectionId: String(d.connectionId),
      provider: d.provider as SocialProviderId,
      tokenVersion: Number(d.tokenVersion),
      status: d.status,
      secretBackendRef: String(d.secretBackendRef),
      dekKeyId: String(d.dekKeyId),
      kekVersion: String(d.kekVersion),
      scopes: Array.isArray(d.scopes) ? d.scopes.map(String) : [],
      issuedAt: new Date(d.issuedAt),
      accessTokenExpiresAt: new Date(d.accessTokenExpiresAt),
      refreshTokenExpiresAt: d.refreshTokenExpiresAt ? new Date(d.refreshTokenExpiresAt) : null,
      supersededAt: d.supersededAt ? new Date(d.supersededAt) : null,
      supersededByVersion: d.supersededByVersion ?? null,
      graceExpiresAt: d.graceExpiresAt ? new Date(d.graceExpiresAt) : null,
      leaseFencingToken: String(d.leaseFencingToken),
      importedFrom: d.importedFrom,
    }));
  }

  async compareAndSwapActiveTokenVersion(args: {
    provider: SocialProviderId;
    connectionId: string;
    expectedCurrentVersion: number;
    nextVersion: SocialVaultTokenVersionRecord;
    leaseLockToken: string;
    now: Date;
  }): Promise<boolean> {
    try {
      await withMongoTransaction(async (session) => {
        if (args.leaseLockToken.startsWith("lease_")) {
          const liveLease = await RuntimeLeaseModel.findOne(
            {
              name: `vault:refresh:${args.connectionId}`,
              lockToken: args.leaseLockToken,
              expiresAt: { $gt: args.now },
            },
            null,
            { session },
          ).lean();
          if (!liveLease) {
            throw new AbortCasTransactionError();
          }
        }

        const connRes = await SocialConnectionModel.updateOne(
          {
            _id: args.connectionId,
            provider: args.provider,
            activeTokenVersion: args.expectedCurrentVersion,
          },
          {
            $set: {
              activeTokenVersion: args.nextVersion.tokenVersion,
              accessTokenExpiresAt: args.nextVersion.accessTokenExpiresAt,
              refreshTokenExpiresAt: args.nextVersion.refreshTokenExpiresAt,
              refreshedAt: args.now,
              status: "active",
              scopes: args.nextVersion.scopes,
            },
          },
          { session },
        );
        if (connRes.modifiedCount !== 1) {
          throw new AbortCasTransactionError();
        }

        if (args.expectedCurrentVersion > 0) {
          const supersedeRes = await VaultTokenVersionModel.updateOne(
            {
              connectionId: args.connectionId,
              tokenVersion: args.expectedCurrentVersion,
              status: "active",
            },
            {
              $set: {
                status: "superseded",
                supersededAt: args.now,
                supersededByVersion: args.nextVersion.tokenVersion,
                graceExpiresAt: args.nextVersion.graceExpiresAt,
              },
            },
            { session },
          );
          if (supersedeRes.modifiedCount !== 1) {
            throw new AbortCasTransactionError();
          }
        }

        const activateRes = await VaultTokenVersionModel.updateOne(
          {
            connectionId: args.connectionId,
            tokenVersion: args.nextVersion.tokenVersion,
            status: "staged",
            leaseFencingToken: args.leaseLockToken,
          },
          { $set: { status: "active" } },
          { session },
        );
        if (activateRes.modifiedCount !== 1) {
          throw new AbortCasTransactionError();
        }
      });
      return true;
    } catch (error) {
      if (error instanceof AbortCasTransactionError) {
        return false;
      }
      throw error;
    }
  }

  async markReauthRequiredAndRevoke(args: {
    provider: SocialProviderId;
    connectionId: string;
    nextStatus: "reauth_required" | "revoked" | "disconnected";
    tokenStatus: "revoked" | "compromised";
    now: Date;
  }): Promise<void> {
    await withMongoTransaction(async (session) => {
      await SocialConnectionModel.updateOne(
        { _id: args.connectionId, provider: args.provider },
        { $set: { status: args.nextStatus, refreshedAt: args.now } },
        { session },
      );
      await VaultTokenVersionModel.updateMany(
        { connectionId: args.connectionId, status: { $in: ["active", "staged"] } },
        { $set: { status: args.tokenStatus } },
        { session },
      );
    });
  }

  async appendAudit(
    entry: Omit<SocialVaultAuditRecord, "seq" | "prevEntrySha256" | "entrySha256" | "hmacSha256">,
  ): Promise<SocialVaultAuditRecord> {
    const maxAttempts = 8;
    const crypto = this.resolveCryptoOrFallback();
    const hmacKey = this.resolveHmacKey();

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        let materialized!: SocialVaultAuditRecord;
        await withMongoTransaction(async (session) => {
          const latest = (await VaultAuditLogModel.findOne({}, null, { session })
            .sort({ seq: -1 })
            .lean()) as { seq?: number; entrySha256?: string } | null;
          const seq = Number(latest?.seq || 0) + 1;
          const prevEntrySha256 = String(latest?.entrySha256 || "GENESIS");
          materialized = crypto.signAuditRecord(
            { ...entry, seq, prevEntrySha256 },
            hmacKey,
          );
          await VaultAuditLogModel.create(
            [
              {
                _id: materialized.auditId,
                seq: materialized.seq,
                prevEntrySha256: materialized.prevEntrySha256,
                entrySha256: materialized.entrySha256,
                hmacSha256: materialized.hmacSha256,
                occurredAt: materialized.occurredAt,
                actorOpId: materialized.actorOpId,
                actorAuthMethod: materialized.actorAuthMethod,
                action: materialized.action,
                provider: materialized.provider,
                connectionId: materialized.connectionId,
                credentialId: materialized.credentialId,
                tokenVersion: materialized.tokenVersion,
                outcome: materialized.outcome,
                reasonCode: materialized.reasonCode,
                correlationId: materialized.correlationId,
              },
            ],
            { session },
          );
        });
        return materialized;
      } catch (error) {
        const code = Number((error as { code?: number } | null)?.code || 0);
        const isRetryable =
          code === 11000
          || code === 112
          || (Array.isArray((error as { errorLabels?: string[] })?.errorLabels)
            && (error as { errorLabels: string[] }).errorLabels.includes("TransientTransactionError"));
        if (!isRetryable || attempt === maxAttempts) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, attempt * 10));
      }
    }
    throw new Error("Exhausted retries appending vault audit log");
  }

  async listAudits(limit = 50): Promise<SocialVaultAuditRecord[]> {
    const safeLimit = Math.max(1, Math.min(Number.isFinite(limit) ? Math.trunc(limit) : 50, 200));
    const docs = (await VaultAuditLogModel.find({})
      .sort({ seq: -1 })
      .limit(safeLimit)
      .lean()) as Array<Record<string, any>>;
    return docs.map((d) => ({
      auditId: String(d._id),
      seq: Number(d.seq),
      prevEntrySha256: String(d.prevEntrySha256),
      entrySha256: String(d.entrySha256),
      hmacSha256: String(d.hmacSha256),
      occurredAt: new Date(d.occurredAt),
      actorOpId: String(d.actorOpId),
      actorAuthMethod: d.actorAuthMethod,
      action: d.action,
      provider: d.provider as SocialProviderId,
      connectionId: d.connectionId ? String(d.connectionId) : null,
      credentialId: d.credentialId ? String(d.credentialId) : null,
      tokenVersion: typeof d.tokenVersion === "number" ? d.tokenVersion : null,
      outcome: d.outcome,
      reasonCode: String(d.reasonCode),
      correlationId: String(d.correlationId),
    }));
  }

  private resolveCryptoOrFallback(): EnvelopeVaultCrypto {
    return this.resolveCrypto();
  }

  private mapCredential(d: Record<string, any>): SocialVaultCredentialRecord {
    return {
      credentialId: String(d._id),
      provider: d.provider as SocialProviderId,
      authProtocol: d.authProtocol,
      clientKind: d.clientKind,
      secretBackendRef: String(d.secretBackendRef),
      dekKeyId: String(d.dekKeyId),
      kekVersion: String(d.kekVersion),
      status: d.status,
      retireBy: d.retireBy ? String(d.retireBy) : null,
      budgetPolicyRef: String(d.budgetPolicyRef),
      rateLimitPolicyRef: String(d.rateLimitPolicyRef),
      lastRotatedAt: new Date(d.lastRotatedAt),
    };
  }
}
