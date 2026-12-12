export const ALL_SOCIAL_PROVIDERS = [
  "x",
  "youtube",
  "meta_instagram",
  "meta_facebook",
  "linkedin",
  "tiktok",
  "threads",
  "bluesky",
  "mastodon",
  "telegram",
] as const;

export type SocialProviderId = (typeof ALL_SOCIAL_PROVIDERS)[number];

export interface SealedEnvelope {
  version: "v1";
  algorithm: "aes-256-gcm";
  dekKeyId: string;
  kekVersion: string;
  wrappedDekB64: string;
  wrappedDekIvB64: string;
  wrappedDekTagB64: string;
  ivB64: string;
  authTagB64: string;
  ciphertextB64: string;
}

export interface ProviderBudgetPolicy {
  testCapUsd: number;
  totalCapUsd: number;
  rateLimitPolicyRef: string;
}

export interface ProviderRuntimeConfig {
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
}

export interface ProviderTokenSet {
  accessToken: string;
  refreshToken?: string;
  expiresInSeconds: number;
  scopes: string[];
  tokenType: string;
}

export interface SocialAuthProvider {
  readonly providerId: SocialProviderId;
  readonly displayName: string;
  readonly authKind: "oauth2_pkce" | "app_password" | "bot_token";
  readonly requiredScopes: readonly string[];
  readonly allowedScopes: readonly string[];
  readonly budgetPolicy: ProviderBudgetPolicy;
  startConnect(
    args: ProviderRuntimeConfig & {
      scopes: readonly string[];
      state: string;
      codeChallenge: string;
    },
  ): Promise<string>;
  exchangeCode(
    args: ProviderRuntimeConfig & {
      code: string;
      codeVerifier: string;
      scopes: readonly string[];
    },
  ): Promise<ProviderTokenSet>;
  refreshToken(
    args: ProviderRuntimeConfig & {
      refreshToken: string;
      scopes: readonly string[];
    },
  ): Promise<ProviderTokenSet>;
  fetchAccountProfile(accessToken: string): Promise<{
    accountId: string;
    accountHandle: string;
  }>;
  revokeToken?(args: ProviderRuntimeConfig & { token: string }): Promise<void>;
}

export interface SecretsBackendPort {
  readonly kind: "envelope-aes-gcm" | "openbao";
  putSecret(
    slotRef: string,
    plaintextJson: string,
    aadContext: string,
  ): Promise<{ slotRef: string; dekKeyId: string; kekVersion: string }>;
  getSecret(slotRef: string, aadContext: string): Promise<string | null>;
  shredSecret(slotRef: string): Promise<void>;
}

export interface SocialVaultCredentialRecord {
  credentialId: string;
  provider: SocialProviderId;
  authProtocol: "oauth2_pkce" | "oauth1a_legacy" | "api_key";
  clientKind: "app_client" | "user_token_pair";
  secretBackendRef: string;
  dekKeyId: string;
  kekVersion: string;
  status: "active" | "deprecated_retiring" | "revoked";
  retireBy: string | null;
  budgetPolicyRef: string;
  rateLimitPolicyRef: string;
  lastRotatedAt: Date;
}

export type SocialConnectionStatus =
  | "pending"
  | "active"
  | "expiring"
  | "reauth_required"
  | "disconnected"
  | "revoked";

export interface SocialVaultConnectionRecord {
  connectionId: string;
  provider: SocialProviderId;
  featureEnabled: boolean;
  credentialId: string;
  accountExternalId: string;
  accountHandle: string;
  status: SocialConnectionStatus;
  scopes: string[];
  tokenType: string;
  activeTokenVersion: number;
  accessTokenExpiresAt: Date | null;
  refreshTokenExpiresAt: Date | null;
  lastUsedAt: Date | null;
  refreshedAt: Date | null;
  budgetCapMicroUsd: number;
  rateLimitPolicyRef: string;
}

export interface SocialVaultTokenVersionRecord {
  tokenVersionId: string;
  connectionId: string;
  provider: SocialProviderId;
  tokenVersion: number;
  status: "staged" | "active" | "superseded" | "revoked" | "compromised";
  secretBackendRef: string;
  dekKeyId: string;
  kekVersion: string;
  scopes: string[];
  issuedAt: Date;
  accessTokenExpiresAt: Date;
  refreshTokenExpiresAt: Date | null;
  supersededAt: Date | null;
  supersededByVersion: number | null;
  graceExpiresAt: Date | null;
  leaseFencingToken: string;
  importedFrom: "oauth2_pkce" | "env_migration";
}

export interface SocialVaultAuditRecord {
  auditId: string;
  seq: number;
  prevEntrySha256: string;
  entrySha256: string;
  hmacSha256: string;
  occurredAt: Date;
  actorOpId: string;
  actorAuthMethod: "passkey_stepup" | "worker_lease" | "cli_migration";
  action:
    | "connect_start"
    | "connect_complete"
    | "token_read"
    | "refresh_attempt"
    | "refresh_commit"
    | "refresh_abort"
    | "reuse_detected"
    | "revoke"
    | "env_import"
    | "stepup_challenge"
    | "oauth1a_rejected"
    | "tampered_action";
  provider: SocialProviderId;
  connectionId: string | null;
  credentialId: string | null;
  tokenVersion: number | null;
  outcome: "allow" | "deny" | "error";
  reasonCode: string;
  correlationId: string;
}

export interface SocialVaultRefreshLease {
  leaseKey: string;
  lockToken: string;
  fencingEpoch: number;
}

export interface SocialVaultRefreshLeasePort {
  acquire(
    leaseKey: string,
    ownerToken: string,
    ttlMs: number,
  ): Promise<SocialVaultRefreshLease | null>;
  release(leaseKey: string, ownerToken: string): Promise<void>;
}

export interface SocialVaultRepositoryPort {
  upsertCredential(rec: SocialVaultCredentialRecord): Promise<void>;
  findCredential(provider: SocialProviderId): Promise<SocialVaultCredentialRecord | null>;
  listCredentials(provider?: SocialProviderId): Promise<SocialVaultCredentialRecord[]>;
  revokeCredential(credentialId: string, at: Date): Promise<void>;

  savePkceAttempt(attempt: {
    stateHash: string;
    provider: SocialProviderId;
    encryptedVerifierRef: string;
    actorOpId: string;
    redirectUri: string;
    expiresAt: Date;
  }): Promise<void>;
  consumePkceAttempt(
    stateHash: string,
    provider: SocialProviderId,
    now: Date,
  ): Promise<{
    encryptedVerifierRef: string;
    actorOpId: string;
    redirectUri: string;
  } | null>;

  loadConnection(provider: SocialProviderId): Promise<SocialVaultConnectionRecord | null>;
  ensureConnectionInitialized(rec: SocialVaultConnectionRecord): Promise<void>;
  touchConnectionLastUsed(connectionId: string, at: Date): Promise<void>;
  upsertConnection(rec: SocialVaultConnectionRecord): Promise<void>;
  saveTokenVersion(rec: SocialVaultTokenVersionRecord): Promise<void>;
  listTokenVersions(connectionId: string): Promise<SocialVaultTokenVersionRecord[]>;

  compareAndSwapActiveTokenVersion(args: {
    provider: SocialProviderId;
    connectionId: string;
    expectedCurrentVersion: number;
    nextVersion: SocialVaultTokenVersionRecord;
    leaseLockToken: string;
    now: Date;
  }): Promise<boolean>;

  markReauthRequiredAndRevoke(args: {
    provider: SocialProviderId;
    connectionId: string;
    nextStatus: "reauth_required" | "revoked" | "disconnected";
    tokenStatus: "revoked" | "compromised";
    now: Date;
  }): Promise<void>;

  appendAudit(
    entry: Omit<SocialVaultAuditRecord, "seq" | "prevEntrySha256" | "entrySha256" | "hmacSha256">,
  ): Promise<SocialVaultAuditRecord>;
  listAudits(limit?: number): Promise<SocialVaultAuditRecord[]>;
}
