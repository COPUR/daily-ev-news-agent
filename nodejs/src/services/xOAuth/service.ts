import { createHash, randomBytes } from "node:crypto";
import { env } from "../../config/env.js";
import { resolveExpectedXUsername } from "../../config/xAccount.js";
import type {
  XOAuthConnection,
  XOAuthProviderPort,
  XOAuthRepositoryPort,
  XOAuthRuntimeConfig,
  XOAuthTokenSet,
} from "./ports.js";
import { isValidXOAuthClientId, normalizeXOAuthClientId } from "./clientIdPolicy.js";

export const EXPECTED_X_USERNAME = resolveExpectedXUsername();
export const REQUIRED_X_OAUTH_SCOPES = [
  "tweet.read",
  "users.read",
  "tweet.write",
  "offline.access",
] as const;

const ATTEMPT_TTL_MS = 10 * 60 * 1000;
const EXPIRY_PREFLIGHT_MS = 90 * 1000;
const MAX_CALLBACK_VALUE_LENGTH = 2_048;

export class XOAuthError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly statusCode = 400,
    public readonly outcome: "failed" | "uncertain" = "failed",
  ) {
    super(message);
  }
}

type XOAuthServiceOptions = {
  now?: () => Date;
  randomUrlSafe?: (bytes: number) => string;
  config: () => XOAuthRuntimeConfig;
};

function hashState(state: string): string {
  return createHash("sha256").update(state).digest("hex");
}

function normalizeScopes(scopes: readonly string[]): string[] {
  return [...new Set(scopes.map((scope) => String(scope).trim()).filter(Boolean))].sort();
}

function assertRequiredScopes(scopes: readonly string[]): void {
  const granted = new Set(normalizeScopes(scopes));
  const missing = REQUIRED_X_OAUTH_SCOPES.filter((scope) => !granted.has(scope));
  if (missing.length) {
    throw new XOAuthError(
      `X authorization is missing required scopes: ${missing.join(", ")}`,
      "missing_x_scope",
      403,
    );
  }
}

function validateRuntimeConfig(config: XOAuthRuntimeConfig): XOAuthRuntimeConfig {
  const clientId = normalizeXOAuthClientId(config.clientId);
  const clientSecret = String(config.clientSecret || "").trim();
  const redirectUri = String(config.redirectUri || "").trim();
  if (!clientId || !clientSecret) {
    throw new XOAuthError("X OAuth2 client credentials are not configured", "x_oauth_unconfigured", 503);
  }
  if (!isValidXOAuthClientId(clientId)) {
    throw new XOAuthError(
      "X OAuth2 client ID must be copied exactly as a visible ASCII value from the X Developer Console",
      "invalid_x_client_id",
      503,
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(redirectUri);
  } catch {
    throw new XOAuthError("X OAuth2 redirect URI is invalid", "invalid_x_redirect_uri", 503);
  }
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && parsed.hostname === "127.0.0.1")) {
    throw new XOAuthError("X OAuth2 redirect URI must use HTTPS or loopback 127.0.0.1", "invalid_x_redirect_uri", 503);
  }
  return { clientId, clientSecret, redirectUri: parsed.toString() };
}

function validateCallbackValue(value: unknown, label: string): string {
  const text = String(value || "").trim();
  if (!text || text.length > MAX_CALLBACK_VALUE_LENGTH || !/^[A-Za-z0-9._~+/=-]+$/.test(text)) {
    throw new XOAuthError(`Invalid X OAuth ${label}`, `invalid_oauth_${label}`, 400);
  }
  return text;
}

function assertExpectedAccount(account: { id: string; username: string }): void {
  const expectedUsername = resolveExpectedXUsername();
  if (!account.id || account.username.toLowerCase() !== expectedUsername) {
    throw new XOAuthError(
      `X account must be @${expectedUsername}`,
      "x_account_mismatch",
      403,
    );
  }
}

function connectionFromToken(args: {
  token: XOAuthTokenSet;
  account: { id: string; username: string };
  now: Date;
  connectedAt?: Date;
}): XOAuthConnection {
  assertRequiredScopes(args.token.scopes);
  if (!args.token.accessToken || !args.token.refreshToken || args.token.expiresInSeconds <= 0) {
    throw new XOAuthError("X did not return a refreshable user token", "invalid_x_token_response", 502);
  }
  return {
    status: "active",
    accountId: args.account.id,
    username: args.account.username.toLowerCase(),
    scopes: normalizeScopes(args.token.scopes),
    tokenType: args.token.tokenType || "bearer",
    accessToken: args.token.accessToken,
    refreshToken: args.token.refreshToken,
    accessTokenExpiresAt: new Date(args.now.getTime() + args.token.expiresInSeconds * 1000),
    connectedAt: args.connectedAt ?? args.now,
    refreshedAt: args.connectedAt ? args.now : null,
  };
}

function providerStatus(error: unknown): number {
  return Number((error as { status?: number; statusCode?: number } | null)?.status
    || (error as { statusCode?: number } | null)?.statusCode
    || 0);
}

export class XOAuthService {
  private readonly now: () => Date;
  private readonly randomUrlSafe: (bytes: number) => string;
  private refreshInFlight: Promise<XOAuthConnection> | null = null;

  constructor(
    private readonly repository: XOAuthRepositoryPort,
    private readonly provider: XOAuthProviderPort,
    private readonly options: XOAuthServiceOptions,
  ) {
    this.now = options.now ?? (() => new Date());
    this.randomUrlSafe = options.randomUrlSafe ?? ((bytes) => randomBytes(bytes).toString("base64url"));
  }

  async startConnection() {
    const config = validateRuntimeConfig(this.options.config());
    const state = this.randomUrlSafe(32);
    const codeVerifier = this.randomUrlSafe(64);
    const expiresAt = new Date(this.now().getTime() + ATTEMPT_TTL_MS);
    await this.repository.saveAttempt({ stateHash: hashState(state), codeVerifier, expiresAt });
    const authorizationUrl = await this.provider.authorizationUrl({
      ...config,
      scopes: REQUIRED_X_OAUTH_SCOPES,
      state,
      codeVerifier,
    });
    return { authorizationUrl, expiresAt: expiresAt.toISOString() };
  }

  async completeCallback(args: { code: unknown; state: unknown }) {
    const code = validateCallbackValue(args.code, "code");
    const state = validateCallbackValue(args.state, "state");
    const attempt = await this.repository.consumeAttempt(hashState(state), this.now());
    if (!attempt) {
      throw new XOAuthError("X OAuth state is invalid, expired, or already used", "invalid_oauth_state", 400);
    }
    const config = validateRuntimeConfig(this.options.config());
    const token = await this.provider.exchangeCode({
      ...config,
      code,
      codeVerifier: attempt.codeVerifier,
      scopes: REQUIRED_X_OAUTH_SCOPES,
    });
    assertRequiredScopes(token.scopes);
    const account = await this.provider.getMe(token.accessToken);
    assertExpectedAccount(account);
    const connection = connectionFromToken({ token, account, now: this.now() });
    await this.repository.saveConnection(connection);
    return this.publicStatus(connection);
  }

  async status() {
    const connection = await this.repository.loadConnection();
    return connection ? this.publicStatus(connection) : {
      connected: false as const,
      expectedUsername: resolveExpectedXUsername(),
      refreshTokenManaged: false,
      publishMode: env.PUBLISHER_MODE,
      dryRun: env.PUBLISHER_MODE === "dry-run",
    };
  }

  async disconnect() {
    await this.repository.disconnect(this.now());
    return { connected: false as const, expectedUsername: resolveExpectedXUsername() };
  }

  async publish(text: string) {
    const payload = String(text || "").trim();
    if (!payload) throw new XOAuthError("X post content is empty", "empty_x_post", 400);
    let connection = await this.preflightConnection();
    let created: { id: string };
    try {
      created = await this.provider.createPost(connection.accessToken, payload);
    } catch (error) {
      const status = providerStatus(error);
      throw new XOAuthError(
        "X create-post request failed",
        "x_post_failed",
        status >= 400 && status < 500 ? status : 502,
        status >= 400 && status < 500 ? "failed" : "uncertain",
      );
    }
    if (!created.id) {
      throw new XOAuthError("X create-post response omitted the post id", "x_post_id_missing", 502, "uncertain");
    }
    try {
      const verified = await this.provider.getPost(connection.accessToken, created.id);
      if (!verified?.id) throw new Error("post not found");
    } catch {
      throw new XOAuthError("X post verification failed", "x_post_verification_failed", 502, "uncertain");
    }
    return {
      tweetId: created.id,
      url: `https://x.com/${resolveExpectedXUsername()}/status/${created.id}`,
      postedAt: this.now().toISOString(),
    };
  }

  async preflight() {
    return this.publicStatus(await this.preflightConnection());
  }

  async refresh() {
    return this.publicStatus(await this.preflightConnection(true));
  }

  private async preflightConnection(forceRefresh = false): Promise<XOAuthConnection> {
    let connection = await this.repository.loadConnection();
    if (!connection) {
      throw new XOAuthError("X OAuth2 account is not connected", "x_oauth_not_connected", 503);
    }
    assertRequiredScopes(connection.scopes);
    const config = validateRuntimeConfig(this.options.config());
    if (forceRefresh || connection.accessTokenExpiresAt.getTime() <= this.now().getTime() + EXPIRY_PREFLIGHT_MS) {
      connection = await this.refreshConnection(connection, config);
    }
    const account = await this.provider.getMe(connection.accessToken);
    assertExpectedAccount(account);
    if (account.id !== connection.accountId) {
      throw new XOAuthError("X account identity does not match the approved connection", "x_account_mismatch", 403);
    }
    return connection;
  }

  private async refreshConnection(
    connection: XOAuthConnection,
    config: XOAuthRuntimeConfig,
  ): Promise<XOAuthConnection> {
    if (this.refreshInFlight) return this.refreshInFlight;

    this.refreshInFlight = (async () => {
      let refreshedToken: XOAuthTokenSet;
      try {
        refreshedToken = await this.provider.refreshAccessToken({
          ...config,
          refreshToken: connection.refreshToken,
          scopes: REQUIRED_X_OAUTH_SCOPES,
        });
      } catch (error) {
        const status = providerStatus(error);
        throw new XOAuthError(
          "X access-token refresh failed",
          "x_token_refresh_failed",
          status >= 400 && status < 500 ? status : 502,
        );
      }

      // OAuth providers may omit unchanged refresh tokens or scopes.
      const token: XOAuthTokenSet = {
        ...refreshedToken,
        refreshToken: refreshedToken.refreshToken || connection.refreshToken,
        scopes: refreshedToken.scopes.length ? refreshedToken.scopes : connection.scopes,
      };
      const account = await this.provider.getMe(token.accessToken);
      assertExpectedAccount(account);
      if (account.id !== connection.accountId) {
        throw new XOAuthError("X account identity changed during refresh", "x_account_mismatch", 403);
      }
      const refreshed = connectionFromToken({
        token,
        account,
        now: this.now(),
        connectedAt: connection.connectedAt,
      });
      await this.repository.saveConnection(refreshed);
      return refreshed;
    })();

    try {
      return await this.refreshInFlight;
    } finally {
      this.refreshInFlight = null;
    }
  }

  private publicStatus(connection: XOAuthConnection) {
    return {
      connected: true as const,
      accountId: connection.accountId,
      username: connection.username,
      expectedUsername: resolveExpectedXUsername(),
      scopes: [...connection.scopes],
      refreshTokenManaged: Boolean(connection.refreshToken),
      accessTokenExpiresAt: connection.accessTokenExpiresAt.toISOString(),
      connectedAt: connection.connectedAt.toISOString(),
      refreshedAt: connection.refreshedAt?.toISOString() ?? null,
    };
  }
}
