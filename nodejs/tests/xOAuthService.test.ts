import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  REQUIRED_X_OAUTH_SCOPES,
  XOAuthError,
  XOAuthService,
} from "../src/services/xOAuth/service.js";
import type {
  XOAuthConnection,
  XOAuthProviderPort,
  XOAuthRepositoryPort,
} from "../src/services/xOAuth/ports.js";

const NOW = new Date("2026-08-08T18:00:00.000Z");

function repositoryMock(): XOAuthRepositoryPort {
  let attempt: { stateHash: string; codeVerifier: string; expiresAt: Date } | null = null;
  let connection: XOAuthConnection | null = null;
  return {
    saveAttempt: vi.fn(async (value) => { attempt = value; }),
    consumeAttempt: vi.fn(async (stateHash, now) => {
      if (!attempt || attempt.stateHash !== stateHash || attempt.expiresAt <= now) return null;
      const consumed = attempt;
      attempt = null;
      return { codeVerifier: consumed.codeVerifier };
    }),
    loadConnection: vi.fn(async () => connection),
    saveConnection: vi.fn(async (value) => { connection = value; }),
    disconnect: vi.fn(async () => { connection = null; }),
  };
}

function providerMock(): XOAuthProviderPort {
  return {
    authorizationUrl: vi.fn(async ({ state }) => `https://x.com/i/oauth2/authorize?state=${state}`),
    exchangeCode: vi.fn(async () => ({
      accessToken: "access-1",
      refreshToken: "refresh-1",
      expiresInSeconds: 7200,
      scopes: [...REQUIRED_X_OAUTH_SCOPES],
      tokenType: "bearer",
    })),
    refreshAccessToken: vi.fn(async () => ({
      accessToken: "access-2",
      refreshToken: "refresh-2",
      expiresInSeconds: 7200,
      scopes: [...REQUIRED_X_OAUTH_SCOPES],
      tokenType: "bearer",
    })),
    getMe: vi.fn(async () => ({ id: "32391421", username: "ev_news_editorial" })),
    createPost: vi.fn(async () => ({ id: "post-42" })),
    getPost: vi.fn(async () => ({ id: "post-42" })),
  };
}

function createService(repository = repositoryMock(), provider = providerMock()) {
  return {
    repository,
    provider,
    service: new XOAuthService(repository, provider, {
      now: () => new Date(NOW),
      randomUrlSafe: vi.fn()
        .mockReturnValueOnce("state-value")
        .mockReturnValueOnce("verifier-value-with-at-least-43-characters-1234567890"),
      config: () => ({
        clientId: "client-id",
        clientSecret: "client-secret",
        redirectUri: "http://127.0.0.1:8000/oauth/x/callback",
      }),
    }),
  };
}

async function connect(service: XOAuthService) {
  await service.startConnection();
  return service.completeCallback({ code: "authorization-code", state: "state-value" });
}

describe("XOAuthService", () => {
  const previousExpectedXUsername = process.env.EXPECTED_X_USERNAME;
  beforeEach(() => vi.restoreAllMocks());
  afterEach(() => {
    if (previousExpectedXUsername === undefined) delete process.env.EXPECTED_X_USERNAME;
    else process.env.EXPECTED_X_USERNAME = previousExpectedXUsername;
  });

  it("creates a bounded PKCE attempt without persisting the plaintext state", async () => {
    const { service, repository, provider } = createService();

    const result = await service.startConnection();

    expect(result.authorizationUrl).toContain("state=state-value");
    expect(repository.saveAttempt).toHaveBeenCalledWith({
      stateHash: createHash("sha256").update("state-value").digest("hex"),
      codeVerifier: "verifier-value-with-at-least-43-characters-1234567890",
      expiresAt: new Date("2026-08-08T18:10:00.000Z"),
    });
    expect(provider.authorizationUrl).toHaveBeenCalledWith(expect.objectContaining({
      scopes: REQUIRED_X_OAUTH_SCOPES,
      state: "state-value",
    }));
  });

  it("rejects a non-ASCII client ID before persisting PKCE state or calling X", async () => {
    const repository = repositoryMock();
    const provider = providerMock();
    const service = new XOAuthService(repository, provider, {
      now: () => new Date(NOW),
      randomUrlSafe: vi.fn(() => "unused-random-value"),
      config: () => ({
        clientId: "client-\u0445-id",
        clientSecret: "client-secret",
        redirectUri: "http://127.0.0.1:8000/oauth/x/callback",
      }),
    });

    await expect(service.startConnection()).rejects.toMatchObject({
      code: "invalid_x_client_id",
      statusCode: 503,
    });
    expect(repository.saveAttempt).not.toHaveBeenCalled();
    expect(provider.authorizationUrl).not.toHaveBeenCalled();
  });

  it("consumes callback state once and rejects replay", async () => {
    const { service } = createService();
    await connect(service);

    await expect(service.completeCallback({ code: "authorization-code", state: "state-value" }))
      .rejects.toMatchObject({ code: "invalid_oauth_state", statusCode: 400 });
  });

  it("rejects a token missing required publishing scopes", async () => {
    const repository = repositoryMock();
    const provider = providerMock();
    vi.mocked(provider.exchangeCode).mockResolvedValue({
      accessToken: "access-1",
      refreshToken: "refresh-1",
      expiresInSeconds: 7200,
      scopes: ["tweet.read", "users.read"],
      tokenType: "bearer",
    });
    const { service } = createService(repository, provider);
    await service.startConnection();

    await expect(service.completeCallback({ code: "authorization-code", state: "state-value" }))
      .rejects.toMatchObject({ code: "missing_x_scope", statusCode: 403 });
    expect(repository.saveConnection).not.toHaveBeenCalled();
  });

  it("rejects any authenticated account other than the configured expected X account", async () => {
    const repository = repositoryMock();
    const provider = providerMock();
    vi.mocked(provider.getMe).mockResolvedValue({ id: "other", username: "someone_else" });
    const { service } = createService(repository, provider);
    await service.startConnection();

    await expect(service.completeCallback({ code: "authorization-code", state: "state-value" }))
      .rejects.toMatchObject({ code: "x_account_mismatch", statusCode: 403 });
    expect(repository.saveConnection).not.toHaveBeenCalled();
  });

  it("refreshes an expiring token and revalidates account and scopes before publishing", async () => {
    const { service, repository, provider } = createService();
    await connect(service);
    const connected = await repository.loadConnection();
    await repository.saveConnection({
      ...connected!,
      accessTokenExpiresAt: new Date(NOW.getTime() + 30_000),
    });

    const result = await service.publish("Onaylanmis Turkce haber");

    expect(provider.refreshAccessToken).toHaveBeenCalledWith(expect.objectContaining({ refreshToken: "refresh-1" }));
    expect(provider.getMe).toHaveBeenLastCalledWith("access-2");
    expect(provider.createPost).toHaveBeenCalledWith("access-2", "Onaylanmis Turkce haber");
    expect(result).toEqual(expect.objectContaining({ tweetId: "post-42", url: "https://x.com/ev_news_editorial/status/post-42" }));
  });

  it("returns only public managed-account metadata from the live preflight", async () => {
    const { service, provider } = createService();
    await connect(service);

    const result = await service.preflight();

    expect(provider.getMe).toHaveBeenLastCalledWith("access-1");
    expect(result).toEqual(expect.objectContaining({
      connected: true,
      username: "ev_news_editorial",
      expectedUsername: "ev_news_editorial",
      scopes: expect.arrayContaining(REQUIRED_X_OAUTH_SCOPES),
      refreshTokenManaged: true,
    }));
    expect(result).not.toHaveProperty("accessToken");
    expect(result).not.toHaveProperty("refreshToken");
  });

  it("forces an access-token refresh and preserves an unrotated refresh token and scopes", async () => {
    const { service, repository, provider } = createService();
    await connect(service);
    vi.mocked(provider.refreshAccessToken).mockResolvedValue({
      accessToken: "access-forced",
      expiresInSeconds: 7200,
      scopes: [],
      tokenType: "bearer",
    });

    const result = await service.refresh();
    const saved = await repository.loadConnection();

    expect(provider.refreshAccessToken).toHaveBeenCalledWith(expect.objectContaining({
      refreshToken: "refresh-1",
    }));
    expect(saved).toEqual(expect.objectContaining({
      accessToken: "access-forced",
      refreshToken: "refresh-1",
      scopes: expect.arrayContaining(REQUIRED_X_OAUTH_SCOPES),
      refreshedAt: NOW,
    }));
    expect(result).toEqual(expect.objectContaining({
      connected: true,
      refreshTokenManaged: true,
      refreshedAt: NOW.toISOString(),
    }));
    expect(result).not.toHaveProperty("accessToken");
    expect(result).not.toHaveProperty("refreshToken");
  });

  it("sanitizes provider failures during an explicit token refresh", async () => {
    const { service, provider } = createService();
    await connect(service);
    vi.mocked(provider.refreshAccessToken).mockRejectedValue(Object.assign(
      new Error("refresh_token=secret-value"),
      { status: 401 },
    ));

    await expect(service.refresh()).rejects.toMatchObject({
      message: "X access-token refresh failed",
      code: "x_token_refresh_failed",
      statusCode: 401,
    });
  });

  it("classifies a transport failure after create dispatch as uncertain", async () => {
    const repository = repositoryMock();
    const provider = providerMock();
    vi.mocked(provider.createPost).mockRejectedValue(new Error("socket closed"));
    const { service } = createService(repository, provider);
    await connect(service);

    await expect(service.publish("Onaylanmis Turkce haber"))
      .rejects.toSatisfy((error: unknown) => error instanceof XOAuthError && error.outcome === "uncertain");
  });

  it("uses EXPECTED_X_USERNAME when overridden in the environment", async () => {
    process.env.EXPECTED_X_USERNAME = "@Editorial_Desk_TR";
    const repository = repositoryMock();
    const provider = providerMock();
    vi.mocked(provider.getMe).mockResolvedValue({ id: "99", username: "editorial_desk_tr" });
    const { service } = createService(repository, provider);

    expect(await service.status()).toMatchObject({
      connected: false,
      expectedUsername: "editorial_desk_tr",
    });

    const connected = await connect(service);
    expect(connected).toMatchObject({
      connected: true,
      username: "editorial_desk_tr",
      expectedUsername: "editorial_desk_tr",
    });
  });
});
