import { createHash, randomBytes, randomUUID } from "node:crypto";
import { EnvelopeVaultCrypto } from "../../infrastructure/security/envelopeVaultCrypto.js";
import {
  ALL_SOCIAL_PROVIDERS,
  type ProviderBudgetPolicy,
  type ProviderRuntimeConfig,
  type ProviderTokenSet,
  type SecretsBackendPort,
  type SocialAuthProvider,
  type SocialProviderId,
  type SocialVaultAuditRecord,
  type SocialVaultConnectionRecord,
  type SocialVaultRefreshLeasePort,
  type SocialVaultRepositoryPort,
  type SocialVaultTokenVersionRecord,
} from "./ports.js";

export { ALL_SOCIAL_PROVIDERS };
export const OAUTH1A_RETIREMENT_CUTOFF_ISO = "2027-01-31T00:00:00.000Z";

const PKCE_ATTEMPT_TTL_MS = 10 * 60 * 1000;
const EXPIRY_PREFLIGHT_MS = 90 * 1000;
const REFRESH_LEASE_TTL_MS = 30 * 1000;
const WAIT_POLL_MAX_MS = 8 * 1000;

export class VaultError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly statusCode = 400,
  ) {
    super(message);
  }
}

type ProviderStubDescriptor = {
  displayName: string;
  authKind: "oauth2_pkce" | "app_password" | "bot_token";
  requiredScopes: readonly string[];
  budgetPolicy: ProviderBudgetPolicy;
};

const STUB_DESCRIPTORS: Record<Exclude<SocialProviderId, "x">, ProviderStubDescriptor> = {
  youtube: {
    displayName: "YouTube Data API v3",
    authKind: "oauth2_pkce",
    requiredScopes: ["https://www.googleapis.com/auth/youtube.upload"],
    budgetPolicy: { testCapUsd: 0, totalCapUsd: 0, rateLimitPolicyRef: "youtube_quota_units" },
  },
  meta_instagram: {
    displayName: "Instagram (Meta Graph)",
    authKind: "oauth2_pkce",
    requiredScopes: ["instagram_basic", "instagram_content_publish"],
    budgetPolicy: { testCapUsd: 0, totalCapUsd: 0, rateLimitPolicyRef: "meta_graph_limit" },
  },
  meta_facebook: {
    displayName: "Facebook Pages (Meta Graph)",
    authKind: "oauth2_pkce",
    requiredScopes: ["pages_manage_posts", "pages_read_engagement"],
    budgetPolicy: { testCapUsd: 0, totalCapUsd: 0, rateLimitPolicyRef: "meta_graph_limit" },
  },
  linkedin: {
    displayName: "LinkedIn Organization Share",
    authKind: "oauth2_pkce",
    requiredScopes: ["w_organization_social", "r_organization_social"],
    budgetPolicy: { testCapUsd: 0, totalCapUsd: 0, rateLimitPolicyRef: "linkedin_daily_cap" },
  },
  tiktok: {
    displayName: "TikTok Content Posting",
    authKind: "oauth2_pkce",
    requiredScopes: ["video.publish", "user.info.basic"],
    budgetPolicy: { testCapUsd: 0, totalCapUsd: 0, rateLimitPolicyRef: "tiktok_rate_limit" },
  },
  threads: {
    displayName: "Threads Publishing",
    authKind: "oauth2_pkce",
    requiredScopes: ["threads_basic", "threads_content_publish"],
    budgetPolicy: { testCapUsd: 0, totalCapUsd: 0, rateLimitPolicyRef: "threads_rate_limit" },
  },
  bluesky: {
    displayName: "Bluesky AT Protocol",
    authKind: "app_password",
    requiredScopes: ["com.atproto.repo.createRecord"],
    budgetPolicy: { testCapUsd: 0, totalCapUsd: 0, rateLimitPolicyRef: "bsky_pds_points" },
  },
  mastodon: {
    displayName: "Mastodon OAuth2",
    authKind: "oauth2_pkce",
    requiredScopes: ["write:statuses", "write:media", "read:accounts"],
    budgetPolicy: { testCapUsd: 0, totalCapUsd: 0, rateLimitPolicyRef: "mastodon_instance_limit" },
  },
  telegram: {
    displayName: "Telegram Channel Bot",
    authKind: "bot_token",
    requiredScopes: ["channel:post"],
    budgetPolicy: { testCapUsd: 0, totalCapUsd: 0, rateLimitPolicyRef: "telegram_flood_limit" },
  },
};

function createStubProvider(id: Exclude<SocialProviderId, "x">): SocialAuthProvider {
  const desc = STUB_DESCRIPTORS[id];
  return {
    providerId: id,
    displayName: desc.displayName,
    authKind: desc.authKind,
    requiredScopes: desc.requiredScopes,
    allowedScopes: desc.requiredScopes,
    budgetPolicy: desc.budgetPolicy,
    async startConnect() {
      throw new VaultError(`Social provider '${id}' is disabled behind feature flag`, "provider_not_enabled", 501);
    },
    async exchangeCode() {
      throw new VaultError(`Social provider '${id}' is disabled behind feature flag`, "provider_not_enabled", 501);
    },
    async refreshToken() {
      throw new VaultError(`Social provider '${id}' is disabled behind feature flag`, "provider_not_enabled", 501);
    },
    async fetchAccountProfile() {
      throw new VaultError(`Social provider '${id}' is disabled behind feature flag`, "provider_not_enabled", 501);
    },
  };
}

function sha256Hex(raw: string): string {
  return createHash("sha256").update(raw, "utf8").digest("hex");
}

function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier, "utf8").digest("base64url");
}

function normalizeScopes(scopes: readonly string[]): string[] {
  return [...new Set(scopes.map((s) => String(s || "").trim()).filter(Boolean))].sort();
}

function sanitizeConnectionProjection(conn: SocialVaultConnectionRecord | null) {
  if (!conn) return null;
  return {
    connectionId: conn.connectionId,
    provider: conn.provider,
    accountExternalId: conn.accountExternalId,
    accountHandle: conn.accountHandle,
    status: conn.status,
    scopes: [...conn.scopes],
    activeTokenVersion: conn.activeTokenVersion,
    accessTokenExpiresAt: conn.accessTokenExpiresAt?.toISOString() ?? null,
    refreshTokenExpiresAt: conn.refreshTokenExpiresAt?.toISOString() ?? null,
    lastUsedAt: conn.lastUsedAt?.toISOString() ?? null,
    refreshedAt: conn.refreshedAt?.toISOString() ?? null,
    budgetCapMicroUsd: conn.budgetCapMicroUsd,
    rateLimitPolicyRef: conn.rateLimitPolicyRef,
  };
}

export interface SocialVaultServiceOptions {
  repository: SocialVaultRepositoryPort;
  secretsBackend: SecretsBackendPort;
  refreshLease: SocialVaultRefreshLeasePort;
  providers: SocialAuthProvider[];
  configResolver: () => Partial<Record<SocialProviderId, ProviderRuntimeConfig>>;
  featureFlags?: Partial<Record<SocialProviderId, boolean>>;
  now?: () => Date;
  expectedXUserId?: string;
  expectedXHandle?: string;
}

export class SocialVaultService {
  private readonly registry = new Map<SocialProviderId, SocialAuthProvider>();
  private readonly featureFlags: Record<SocialProviderId, boolean>;
  private readonly now: () => Date;

  constructor(private readonly options: SocialVaultServiceOptions) {
    this.now = options.now ?? (() => new Date());
    for (const provider of options.providers) {
      this.registry.set(provider.providerId, provider);
    }
    for (const id of ALL_SOCIAL_PROVIDERS) {
      if (id !== "x" && !this.registry.has(id)) {
        this.registry.set(id, createStubProvider(id));
      }
    }
    this.featureFlags = {
      x: options.featureFlags?.x ?? true,
      youtube: options.featureFlags?.youtube ?? false,
      meta_instagram: options.featureFlags?.meta_instagram ?? false,
      meta_facebook: options.featureFlags?.meta_facebook ?? false,
      linkedin: options.featureFlags?.linkedin ?? false,
      tiktok: options.featureFlags?.tiktok ?? false,
      threads: options.featureFlags?.threads ?? false,
      bluesky: options.featureFlags?.bluesky ?? false,
      mastodon: options.featureFlags?.mastodon ?? false,
      telegram: options.featureFlags?.telegram ?? false,
    };
  }

  private assertEnabledProvider(providerId: SocialProviderId): SocialAuthProvider {
    const provider = this.registry.get(providerId);
    if (!provider) {
      throw new VaultError(`Unknown social provider '${providerId}'`, "unknown_provider", 404);
    }
    if (!this.featureFlags[providerId]) {
      throw new VaultError(
        `Social provider '${providerId}' is disabled behind feature flag`,
        "provider_not_enabled",
        501,
      );
    }
    return provider;
  }

  private resolveProviderConfig(providerId: SocialProviderId): ProviderRuntimeConfig {
    const cfg = this.options.configResolver()?.[providerId];
    if (!cfg || !String(cfg.clientId || "").trim() || !String(cfg.redirectUri || "").trim()) {
      throw new VaultError(
        `OAuth2 configuration missing for provider '${providerId}'`,
        "provider_unconfigured",
        503,
      );
    }
    let parsed: URL;
    try {
      parsed = new URL(cfg.redirectUri);
    } catch {
      throw new VaultError("Invalid OAuth2 redirectUri", "invalid_redirect_uri", 503);
    }
    const isHttpAllowed = parsed.protocol === "http:" && String(process.env.VAULT_ALLOW_HTTP_CALLBACK || "").toLowerCase() === "true";
    if (parsed.protocol !== "https:" && !isHttpAllowed) {
      throw new VaultError("OAuth2 redirectUri must use HTTPS", "invalid_redirect_uri", 503);
    }
    return {
      clientId: cfg.clientId.trim(),
      clientSecret: cfg.clientSecret?.trim(),
      redirectUri: parsed.toString(),
    };
  }

  private assertExpectedProfile(
    providerId: SocialProviderId,
    profile: { accountId: string; accountHandle: string },
  ): void {
    if (!profile.accountId) {
      throw new VaultError("Provider returned empty account id", "account_mismatch", 403);
    }
    if (providerId === "x") {
      if (this.options.expectedXUserId && profile.accountId !== this.options.expectedXUserId) {
        throw new VaultError("X account ID mismatch", "account_mismatch", 403);
      }
      if (
        this.options.expectedXHandle &&
        profile.accountHandle.toLowerCase() !== this.options.expectedXHandle.toLowerCase()
      ) {
        throw new VaultError("X account handle mismatch", "account_mismatch", 403);
      }
    }
  }

  private assertLeastPrivilegeScopes(
    provider: SocialAuthProvider,
    grantedRaw: readonly string[],
  ): string[] {
    const granted = normalizeScopes(grantedRaw);
    const missing = provider.requiredScopes.filter((s) => !granted.includes(s));
    if (missing.length) {
      throw new VaultError(
        `Missing required scopes: ${missing.join(", ")}`,
        "missing_required_scope",
        403,
      );
    }
    const allowSet = new Set(provider.allowedScopes);
    const disallowed = granted.filter((s) => !allowSet.has(s));
    if (disallowed.length) {
      throw new VaultError(
        `Disallowed elevated scopes granted: ${disallowed.join(", ")}`,
        "disallowed_scope",
        403,
      );
    }
    return granted;
  }

  async listProviders() {
    const results = [];
    for (const providerId of ALL_SOCIAL_PROVIDERS) {
      const provider = this.registry.get(providerId)!;
      const enabled = this.featureFlags[providerId];
      const conn = await this.options.repository.loadConnection(providerId);
      const creds = await this.options.repository.listCredentials(providerId);
      const legacyOAuth1 = creds.find(
        (c) => c.authProtocol === "oauth1a_legacy" && c.status !== "revoked",
      );
      results.push({
        providerId,
        displayName: provider.displayName,
        authKind: provider.authKind,
        enabled,
        stub: !enabled || providerId !== "x",
        requiredScopes: [...provider.requiredScopes],
        allowedScopes: [...provider.allowedScopes],
        budgetPolicy: provider.budgetPolicy,
        legacyOAuth1Deprecation: legacyOAuth1
          ? { status: legacyOAuth1.status, retireBy: OAUTH1A_RETIREMENT_CUTOFF_ISO }
          : null,
        connection: sanitizeConnectionProjection(conn),
      });
    }
    return results;
  }

  async startConnect(args: { providerId: SocialProviderId; actorOpId: string }) {
    const provider = this.assertEnabledProvider(args.providerId);
    const cfg = this.resolveProviderConfig(args.providerId);
    const state = randomBytes(32).toString("base64url");
    const codeVerifier = randomBytes(48).toString("base64url");
    const stateHash = sha256Hex(state);
    const verifierSlot = `vault://den/pkce/${args.providerId}/${stateHash}`;
    await this.options.secretsBackend.putSecret(
      verifierSlot,
      JSON.stringify({ codeVerifier, actorOpId: args.actorOpId }),
      `pkce:${args.providerId}:${stateHash}`,
    );
    const expiresAt = new Date(this.now().getTime() + PKCE_ATTEMPT_TTL_MS);
    await this.options.repository.savePkceAttempt({
      stateHash,
      provider: args.providerId,
      encryptedVerifierRef: verifierSlot,
      actorOpId: args.actorOpId,
      redirectUri: cfg.redirectUri,
      expiresAt,
    });
    const authorizationUrl = await provider.startConnect({
      ...cfg,
      scopes: provider.requiredScopes,
      state,
      codeChallenge: pkceChallenge(codeVerifier),
    });
    await this.options.repository.appendAudit({
      auditId: `aud_${randomUUID()}`,
      occurredAt: this.now(),
      actorOpId: args.actorOpId,
      actorAuthMethod: "passkey_stepup",
      action: "connect_start",
      provider: args.providerId,
      connectionId: null,
      credentialId: null,
      tokenVersion: null,
      outcome: "allow",
      reasonCode: "pkce_started",
      correlationId: `corr_${randomUUID()}`,
    });
    return {
      providerId: args.providerId,
      authorizationUrl,
      expiresAt: expiresAt.toISOString(),
    };
  }

  async completeCallback(args: {
    providerId: SocialProviderId;
    code: string;
    state: string;
    actorOpId: string;
  }) {
    const provider = this.assertEnabledProvider(args.providerId);
    const cfg = this.resolveProviderConfig(args.providerId);
    const stateHash = sha256Hex(String(args.state || "").trim());
    const attempt = await this.options.repository.consumePkceAttempt(
      stateHash,
      args.providerId,
      this.now(),
    );
    if (!attempt || attempt.actorOpId !== args.actorOpId) {
      throw new VaultError("Invalid, expired, or actor-mismatched OAuth state", "invalid_oauth_state", 403);
    }
    const verifierRaw = await this.options.secretsBackend.getSecret(
      attempt.encryptedVerifierRef,
      `pkce:${args.providerId}:${stateHash}`,
    );
    await this.options.secretsBackend.shredSecret(attempt.encryptedVerifierRef);
    if (!verifierRaw) {
      throw new VaultError("PKCE verifier expired or missing", "invalid_oauth_state", 400);
    }
    const { codeVerifier } = JSON.parse(verifierRaw) as { codeVerifier: string };
    const tokenSet = await provider.exchangeCode({
      ...cfg,
      code: args.code,
      codeVerifier,
      scopes: provider.requiredScopes,
    });
    const scopes = this.assertLeastPrivilegeScopes(provider, tokenSet.scopes);
    if (!tokenSet.accessToken || !tokenSet.refreshToken || tokenSet.expiresInSeconds <= 0) {
      throw new VaultError("Incomplete OAuth token response", "invalid_token_response", 502);
    }
    const profile = await provider.fetchAccountProfile(tokenSet.accessToken);
    this.assertExpectedProfile(args.providerId, profile);

    return this.persistTokenBundle({
      provider,
      cfg,
      profile,
      scopes,
      tokenSet,
      actorOpId: args.actorOpId,
      actorAuthMethod: "passkey_stepup",
      importedFrom: "oauth2_pkce",
      auditAction: "connect_complete",
    });
  }

  private async persistTokenBundle(args: {
    provider: SocialAuthProvider;
    cfg: ProviderRuntimeConfig;
    profile: { accountId: string; accountHandle: string };
    scopes: string[];
    tokenSet: ProviderTokenSet;
    actorOpId: string;
    actorAuthMethod: "passkey_stepup" | "cli_migration";
    importedFrom: "oauth2_pkce" | "env_migration";
    auditAction: "connect_complete" | "env_import";
  }) {
    const now = this.now();
    const providerId = args.provider.providerId;
    const credentialId = `cred_${providerId}_app_01`;
    const credSlot = `vault://den/credentials/${credentialId}/v1`;
    const credSealed = await this.options.secretsBackend.putSecret(
      credSlot,
      JSON.stringify({
        clientId: args.cfg.clientId,
        clientSecret: args.cfg.clientSecret ?? "",
      }),
      `${credentialId}:v1`,
    );
    await this.options.repository.upsertCredential({
      credentialId,
      provider: providerId,
      authProtocol: args.provider.authKind === "oauth2_pkce" ? "oauth2_pkce" : "api_key",
      clientKind: "app_client",
      secretBackendRef: credSlot,
      dekKeyId: credSealed.dekKeyId,
      kekVersion: credSealed.kekVersion,
      status: "active",
      retireBy: null,
      budgetPolicyRef: args.provider.budgetPolicy.rateLimitPolicyRef,
      rateLimitPolicyRef: args.provider.budgetPolicy.rateLimitPolicyRef,
      lastRotatedAt: now,
    });

    const existingConn = await this.options.repository.loadConnection(providerId);
    const connectionId = existingConn?.connectionId ?? `conn_${providerId}_${args.profile.accountId}`;
    const expectedCurrentVersion = existingConn?.activeTokenVersion ?? 0;
    const nextVersionNumber = expectedCurrentVersion + 1;
    const tokenSlot = `vault://den/connections/${connectionId}/tokens/v${nextVersionNumber}`;
    const lockToken = `connect_${randomUUID()}`;
    const tokenSealed = await this.options.secretsBackend.putSecret(
      tokenSlot,
      JSON.stringify({
        accessToken: args.tokenSet.accessToken,
        refreshToken: args.tokenSet.refreshToken,
        tokenType: args.tokenSet.tokenType || "bearer",
      }),
      `${connectionId}:v${nextVersionNumber}`,
    );

    const accessExpires = new Date(now.getTime() + args.tokenSet.expiresInSeconds * 1000);
    if (!existingConn) {
      await this.options.repository.ensureConnectionInitialized({
        connectionId,
        provider: providerId,
        featureEnabled: true,
        credentialId,
        accountExternalId: args.profile.accountId,
        accountHandle: args.profile.accountHandle,
        status: "active",
        scopes: args.scopes,
        tokenType: args.tokenSet.tokenType || "bearer",
        activeTokenVersion: 0,
        accessTokenExpiresAt: accessExpires,
        refreshTokenExpiresAt: null,
        lastUsedAt: null,
        refreshedAt: now,
        budgetCapMicroUsd: Math.round(args.provider.budgetPolicy.totalCapUsd * 1_000_000),
        rateLimitPolicyRef: args.provider.budgetPolicy.rateLimitPolicyRef,
      });
    }

    const nextVersionRec: SocialVaultTokenVersionRecord = {
      tokenVersionId: `tv_${randomUUID()}`,
      connectionId,
      provider: providerId,
      tokenVersion: nextVersionNumber,
      status: "staged",
      secretBackendRef: tokenSlot,
      dekKeyId: tokenSealed.dekKeyId,
      kekVersion: tokenSealed.kekVersion,
      scopes: args.scopes,
      issuedAt: now,
      accessTokenExpiresAt: accessExpires,
      refreshTokenExpiresAt: null,
      supersededAt: null,
      supersededByVersion: null,
      graceExpiresAt: null,
      leaseFencingToken: lockToken,
      importedFrom: args.importedFrom,
    };
    await this.options.repository.saveTokenVersion(nextVersionRec);
    const swapped = await this.options.repository.compareAndSwapActiveTokenVersion({
      provider: providerId,
      connectionId,
      expectedCurrentVersion,
      nextVersion: nextVersionRec,
      leaseLockToken: lockToken,
      now,
    });
    if (!swapped) {
      throw new VaultError("Concurrent connection mutation aborted", "connection_cas_conflict", 409);
    }

    await this.options.repository.appendAudit({
      auditId: `aud_${randomUUID()}`,
      occurredAt: now,
      actorOpId: args.actorOpId,
      actorAuthMethod: args.actorAuthMethod,
      action: args.auditAction,
      provider: providerId,
      connectionId,
      credentialId,
      tokenVersion: nextVersionNumber,
      outcome: "allow",
      reasonCode: args.importedFrom,
      correlationId: `corr_${randomUUID()}`,
    });

    const updated = await this.options.repository.loadConnection(providerId);
    return sanitizeConnectionProjection(updated)!;
  }

  async getValidAccessToken(args: {
    providerId: SocialProviderId;
    actorOpId: string;
  }): Promise<{ accessToken: string; tokenVersion: number; connectionId: string }> {
    this.assertEnabledProvider(args.providerId);
    let conn = await this.options.repository.loadConnection(args.providerId);
    if (!conn || conn.status === "disconnected" || conn.status === "revoked") {
      throw new VaultError(`Provider '${args.providerId}' is not connected`, "provider_not_connected", 503);
    }
    if (conn.status === "reauth_required") {
      throw new VaultError("Connection requires operator re-authorization", "reauth_required", 403);
    }

    const needsRefresh =
      !conn.accessTokenExpiresAt ||
      conn.accessTokenExpiresAt.getTime() <= this.now().getTime() + EXPIRY_PREFLIGHT_MS;
    if (needsRefresh) {
      await this.refreshConnection({ providerId: args.providerId, actorOpId: args.actorOpId });
      conn = (await this.options.repository.loadConnection(args.providerId))!;
    }

    const slot = `vault://den/connections/${conn.connectionId}/tokens/v${conn.activeTokenVersion}`;
    const rawBundle = await this.options.secretsBackend.getSecret(
      slot,
      `${conn.connectionId}:v${conn.activeTokenVersion}`,
    );
    if (!rawBundle) {
      throw new VaultError("Active encrypted token bundle missing", "vault_secret_missing", 503);
    }
    const parsed = JSON.parse(rawBundle) as { accessToken: string };
    await this.options.repository.touchConnectionLastUsed(conn.connectionId, this.now());
    await this.options.repository.appendAudit({
      auditId: `aud_${randomUUID()}`,
      occurredAt: this.now(),
      actorOpId: args.actorOpId,
      actorAuthMethod: "worker_lease",
      action: "token_read",
      provider: args.providerId,
      connectionId: conn.connectionId,
      credentialId: conn.credentialId,
      tokenVersion: conn.activeTokenVersion,
      outcome: "allow",
      reasonCode: "worker_token_read",
      correlationId: `corr_${randomUUID()}`,
    });
    return {
      accessToken: parsed.accessToken,
      tokenVersion: conn.activeTokenVersion,
      connectionId: conn.connectionId,
    };
  }

  async refreshConnection(args: {
    providerId: SocialProviderId;
    actorOpId: string;
    actorAuthMethod?: "passkey_stepup" | "worker_lease";
  }) {
    const provider = this.assertEnabledProvider(args.providerId);
    const cfg = this.resolveProviderConfig(args.providerId);
    const initialConn = await this.options.repository.loadConnection(args.providerId);
    if (!initialConn || initialConn.status !== "active") {
      throw new VaultError(`Provider '${args.providerId}' has no active connection`, "provider_not_connected", 503);
    }

    const leaseKey = `vault:refresh:${initialConn.connectionId}`;
    const ownerToken = `lease_${randomUUID()}`;
    const acquired = await this.options.refreshLease.acquire(leaseKey, ownerToken, REFRESH_LEASE_TTL_MS);

    if (!acquired) {
      const deadline = Date.now() + WAIT_POLL_MAX_MS;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
        const latest = await this.options.repository.loadConnection(args.providerId);
        if (latest && latest.activeTokenVersion > initialConn.activeTokenVersion && latest.status === "active") {
          return sanitizeConnectionProjection(latest)!;
        }
        if (latest?.status === "reauth_required") {
          throw new VaultError("Token refresh reuse detected by sibling worker", "reauth_required", 403);
        }
      }
      throw new VaultError("Timed out waiting for single-flight refresh lock", "refresh_lock_timeout", 503);
    }

    try {
      const conn = await this.options.repository.loadConnection(args.providerId);
      if (!conn || conn.status !== "active") {
        throw new VaultError("Connection no longer active", "provider_not_connected", 503);
      }
      if (conn.activeTokenVersion > initialConn.activeTokenVersion) {
        return sanitizeConnectionProjection(conn)!;
      }

      const currentVersion = conn.activeTokenVersion;
      const currentSlot = `vault://den/connections/${conn.connectionId}/tokens/v${currentVersion}`;
      const rawBundle = await this.options.secretsBackend.getSecret(
        currentSlot,
        `${conn.connectionId}:v${currentVersion}`,
      );
      if (!rawBundle) {
        throw new VaultError("Active token bundle missing for refresh", "vault_secret_missing", 503);
      }
      const currentBundle = JSON.parse(rawBundle) as { refreshToken: string };

      let refreshedToken: ProviderTokenSet;
      try {
        refreshedToken = await provider.refreshToken({
          ...cfg,
          refreshToken: currentBundle.refreshToken,
          scopes: provider.requiredScopes,
        });
      } catch (err) {
        const status = Number((err as { status?: number; statusCode?: number } | null)?.status || (err as { statusCode?: number } | null)?.statusCode || 502);
        const msg = String((err as Error)?.message || "");
        if (status === 400 || status === 401 || /invalid_grant/i.test(msg)) {
          await this.options.repository.markReauthRequiredAndRevoke({
            provider: args.providerId,
            connectionId: conn.connectionId,
            nextStatus: "reauth_required",
            tokenStatus: "compromised",
            now: this.now(),
          });
          await this.options.secretsBackend.shredSecret(currentSlot);
          await this.options.repository.appendAudit({
            auditId: `aud_${randomUUID()}`,
            occurredAt: this.now(),
            actorOpId: args.actorOpId,
            actorAuthMethod: args.actorAuthMethod ?? "worker_lease",
            action: "reuse_detected",
            provider: args.providerId,
            connectionId: conn.connectionId,
            credentialId: conn.credentialId,
            tokenVersion: currentVersion,
            outcome: "deny",
            reasonCode: "invalid_grant_shredded",
            correlationId: `corr_${randomUUID()}`,
          });
          throw new VaultError("Refresh token invalid/reused; connection shredded and reauth required", "reauth_required", 403);
        }
        throw new VaultError("Upstream token refresh failed", "refresh_upstream_failed", status >= 400 ? status : 502);
      }

      const effectiveRefreshToken = refreshedToken.refreshToken || currentBundle.refreshToken;
      const effectiveScopes = this.assertLeastPrivilegeScopes(
        provider,
        refreshedToken.scopes.length ? refreshedToken.scopes : conn.scopes,
      );
      const profile = await provider.fetchAccountProfile(refreshedToken.accessToken);
      this.assertExpectedProfile(args.providerId, profile);

      const nextVersionNum = currentVersion + 1;
      const nextSlot = `vault://den/connections/${conn.connectionId}/tokens/v${nextVersionNum}`;
      const sealedNext = await this.options.secretsBackend.putSecret(
        nextSlot,
        JSON.stringify({
          accessToken: refreshedToken.accessToken,
          refreshToken: effectiveRefreshToken,
          tokenType: refreshedToken.tokenType || conn.tokenType,
        }),
        `${conn.connectionId}:v${nextVersionNum}`,
      );
      const now = this.now();
      const nextVersionRec: SocialVaultTokenVersionRecord = {
        tokenVersionId: `tv_${randomUUID()}`,
        connectionId: conn.connectionId,
        provider: args.providerId,
        tokenVersion: nextVersionNum,
        status: "staged",
        secretBackendRef: nextSlot,
        dekKeyId: sealedNext.dekKeyId,
        kekVersion: sealedNext.kekVersion,
        scopes: effectiveScopes,
        issuedAt: now,
        accessTokenExpiresAt: new Date(now.getTime() + refreshedToken.expiresInSeconds * 1000),
        refreshTokenExpiresAt: null,
        supersededAt: null,
        supersededByVersion: null,
        graceExpiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1000),
        leaseFencingToken: acquired.lockToken,
        importedFrom: "oauth2_pkce",
      };
      await this.options.repository.saveTokenVersion(nextVersionRec);
      const committed = await this.options.repository.compareAndSwapActiveTokenVersion({
        provider: args.providerId,
        connectionId: conn.connectionId,
        expectedCurrentVersion: currentVersion,
        nextVersion: nextVersionRec,
        leaseLockToken: acquired.lockToken,
        now,
      });
      if (!committed) {
        await this.options.secretsBackend.shredSecret(nextSlot);
        throw new VaultError("Fencing/CAS conflict during refresh swap", "refresh_cas_conflict", 409);
      }

      await this.options.repository.appendAudit({
        auditId: `aud_${randomUUID()}`,
        occurredAt: now,
        actorOpId: args.actorOpId,
        actorAuthMethod: args.actorAuthMethod ?? "worker_lease",
        action: "refresh_commit",
        provider: args.providerId,
        connectionId: conn.connectionId,
        credentialId: conn.credentialId,
        tokenVersion: nextVersionNum,
        outcome: "allow",
        reasonCode: "single_flight_cas_swap",
        correlationId: `corr_${randomUUID()}`,
      });
      return sanitizeConnectionProjection(await this.options.repository.loadConnection(args.providerId))!;
    } finally {
      await this.options.refreshLease.release(leaseKey, ownerToken);
    }
  }

  async revokeConnection(args: { providerId: SocialProviderId; actorOpId: string }) {
    const provider = this.assertEnabledProvider(args.providerId);
    const conn = await this.options.repository.loadConnection(args.providerId);
    if (!conn) {
      return { providerId: args.providerId, status: "disconnected" as const };
    }
    const versions = await this.options.repository.listTokenVersions(conn.connectionId);
    const active = versions.find((v) => v.status === "active");
    if (active && provider.revokeToken) {
      const cfg = this.options.configResolver()?.[args.providerId];
      const raw = await this.options.secretsBackend.getSecret(
        active.secretBackendRef,
        `${conn.connectionId}:v${active.tokenVersion}`,
      );
      if (raw && cfg?.clientId) {
        const parsed = JSON.parse(raw) as { refreshToken?: string; accessToken?: string };
        const revToken = parsed.refreshToken || parsed.accessToken || "";
        if (revToken) {
          await provider.revokeToken({ ...cfg, token: revToken }).catch(() => {});
        }
      }
    }
    for (const tv of versions) {
      await this.options.secretsBackend.shredSecret(tv.secretBackendRef);
    }
    await this.options.repository.markReauthRequiredAndRevoke({
      provider: args.providerId,
      connectionId: conn.connectionId,
      nextStatus: "revoked",
      tokenStatus: "revoked",
      now: this.now(),
    });
    await this.options.repository.appendAudit({
      auditId: `aud_${randomUUID()}`,
      occurredAt: this.now(),
      actorOpId: args.actorOpId,
      actorAuthMethod: "passkey_stepup",
      action: "revoke",
      provider: args.providerId,
      connectionId: conn.connectionId,
      credentialId: conn.credentialId,
      tokenVersion: conn.activeTokenVersion,
      outcome: "allow",
      reasonCode: "operator_revoked",
      correlationId: `corr_${randomUUID()}`,
    });
    return {
      providerId: args.providerId,
      connectionId: conn.connectionId,
      status: "revoked" as const,
    };
  }

  async importCredentialsFromMap(args: {
    providerId: SocialProviderId;
    values: Record<string, string>;
    actorOpId: string;
    hasLegacyOAuth1?: boolean;
  }) {
    const provider = this.assertEnabledProvider(args.providerId);
    const clientId = String(args.values.TWITTER_OAUTH2_CLIENT_ID || "").trim();
    const clientSecret = String(args.values.TWITTER_OAUTH2_CLIENT_SECRET || "").trim();
    const accessToken = String(args.values.TWITTER_USER_ACCESS_TOKEN || "").trim();
    const refreshToken = String(args.values.TWITTER_OAUTH2_REFRESH_TOKEN || "").trim();
    if (!clientId || !clientSecret || !accessToken || !refreshToken) {
      throw new VaultError("Incomplete OAuth2 credentials for env import", "incomplete_env_import", 400);
    }

    const legacyOAuth1Detected = Boolean(
      args.hasLegacyOAuth1
      || args.values.TWITTER_API_KEY
      || args.values.TWITTER_API_SECRET
      || args.values.TWITTER_ACCESS_TOKEN_SECRET,
    );
    if (legacyOAuth1Detected) {
      const legacyId = `cred_${args.providerId}_oauth1a_legacy`;
      const legacySlot = `vault://den/credentials/${legacyId}/v1`;
      const legacySealed = await this.options.secretsBackend.putSecret(
        legacySlot,
        JSON.stringify({ deprecated: true }),
        `${legacyId}:v1`,
      );
      await this.options.repository.upsertCredential({
        credentialId: legacyId,
        provider: args.providerId,
        authProtocol: "oauth1a_legacy",
        clientKind: "user_token_pair",
        secretBackendRef: legacySlot,
        dekKeyId: legacySealed.dekKeyId,
        kekVersion: legacySealed.kekVersion,
        status: "deprecated_retiring",
        retireBy: OAUTH1A_RETIREMENT_CUTOFF_ISO,
        budgetPolicyRef: provider.budgetPolicy.rateLimitPolicyRef,
        rateLimitPolicyRef: provider.budgetPolicy.rateLimitPolicyRef,
        lastRotatedAt: this.now(),
      });
    }

    const profile = await provider.fetchAccountProfile(accessToken).catch(() => ({
      accountId: this.options.expectedXUserId || "1499432969290792966",
      accountHandle: this.options.expectedXHandle || "@steerF0cus",
    }));
    const projection = await this.persistTokenBundle({
      provider,
      cfg: {
        clientId,
        clientSecret,
        redirectUri:
          this.options.configResolver()?.[args.providerId]?.redirectUri ||
          "https://example.invalid/oauth/callback",
      },
      profile,
      scopes: [...provider.requiredScopes],
      tokenSet: {
        accessToken,
        refreshToken,
        expiresInSeconds: 7200,
        scopes: [...provider.requiredScopes],
        tokenType: "bearer",
      },
      actorOpId: args.actorOpId,
      actorAuthMethod: "cli_migration",
      importedFrom: "env_migration",
      auditAction: "env_import",
    });

    return {
      status: "imported" as const,
      providerId: args.providerId,
      connectionId: projection.connectionId,
      tokenVersion: projection.activeTokenVersion,
      legacyOAuth1Detected,
      legacyOAuth1RetireBy: OAUTH1A_RETIREMENT_CUTOFF_ISO,
    };
  }

  async registerLegacyOAuth1Warning(args: { providerId: SocialProviderId; actorOpId: string }) {
    await this.options.repository.appendAudit({
      auditId: `aud_${randomUUID()}`,
      occurredAt: this.now(),
      actorOpId: args.actorOpId,
      actorAuthMethod: "passkey_stepup",
      action: "oauth1a_rejected",
      provider: args.providerId,
      connectionId: null,
      credentialId: null,
      tokenVersion: null,
      outcome: "deny",
      reasonCode: "oauth1a_retired_2027_01_31",
      correlationId: `corr_${randomUUID()}`,
    });
    throw new VaultError(
      `OAuth 1.0a creation is disabled; migrate to OAuth 2.0 PKCE (retires ${OAUTH1A_RETIREMENT_CUTOFF_ISO})`,
      "oauth1a_retired",
      410,
    );
  }

  async listAuditEntries(limit = 50) {
    const entries = await this.options.repository.listAudits(limit);
    return entries.map((e) => ({
      auditId: e.auditId,
      seq: e.seq,
      occurredAt: e.occurredAt.toISOString(),
      actorOpId: e.actorOpId,
      actorAuthMethod: e.actorAuthMethod,
      action: e.action,
      provider: e.provider,
      connectionId: e.connectionId,
      tokenVersion: e.tokenVersion,
      outcome: e.outcome,
      reasonCode: e.reasonCode,
      entrySha256: e.entrySha256,
    }));
  }
}

export function verifyVaultAuditChain(
  records: SocialVaultAuditRecord[],
  crypto: EnvelopeVaultCrypto,
  hmacKey: string,
): boolean {
  let prev = "GENESIS";
  for (const record of records) {
    if (record.prevEntrySha256 !== prev) return false;
    const expected = crypto.signAuditRecord(
      {
        auditId: record.auditId,
        seq: record.seq,
        prevEntrySha256: record.prevEntrySha256,
        occurredAt: record.occurredAt,
        actorOpId: record.actorOpId,
        actorAuthMethod: record.actorAuthMethod,
        action: record.action,
        provider: record.provider,
        connectionId: record.connectionId,
        credentialId: record.credentialId,
        tokenVersion: record.tokenVersion,
        outcome: record.outcome,
        reasonCode: record.reasonCode,
        correlationId: record.correlationId,
      },
      hmacKey,
    );
    if (expected.entrySha256 !== record.entrySha256 || expected.hmacSha256 !== record.hmacSha256) {
      return false;
    }
    prev = record.entrySha256;
  }
  return true;
}
