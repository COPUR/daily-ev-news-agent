import { afterEach, describe, expect, it, vi } from "vitest";
import type { UiAuthConfig } from "./config";
import type { DpopKeyPair } from "./dpop";
import { OAuthClient, tokenStateFromPayload, type TokenState } from "./oauthClient";

const config: UiAuthConfig = {
  apiBaseUrl: "https://api.example.test",
  authDisabled: false,
  issuer: "https://identity.example.test/realms/daily-ev",
  clientId: "daily-ev-spa",
  scopes: "openid articles:read",
  redirectUri: "https://dashboard.example.test/",
  postLogoutRedirectUri: "https://dashboard.example.test/",
  legacyDashboardUrl: "https://api.example.test/dashboard/",
};

const keyPair = {
  alg: "ES256",
  privateKey: {} as CryptoKey,
  publicJwk: {},
} satisfies DpopKeyPair;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("OAuthClient discovery policy", () => {
  it("accepts exact-issuer, same-origin provider endpoints", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      issuer: config.issuer,
      authorization_endpoint: `${config.issuer}/protocol/openid-connect/auth`,
      token_endpoint: `${config.issuer}/protocol/openid-connect/token`,
      end_session_endpoint: `${config.issuer}/protocol/openid-connect/logout`,
    }), { status: 200, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);

    const metadata = await new OAuthClient(config).metadata();
    expect(metadata.issuer).toBe(config.issuer);
    expect(metadata.token_endpoint).toBe(`${config.issuer}/protocol/openid-connect/token`);
    expect(fetchMock).toHaveBeenCalledWith(
      `${config.issuer}/.well-known/openid-configuration`,
      expect.objectContaining({ credentials: "omit", redirect: "error", cache: "no-store" }),
    );
  });

  it("rejects issuer substitution and cross-origin token endpoints", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
      issuer: "https://attacker.example/realms/daily-ev",
      authorization_endpoint: `${config.issuer}/protocol/openid-connect/auth`,
      token_endpoint: "https://attacker.example/token",
    }), { status: 200, headers: { "Content-Type": "application/json" } })));
    await expect(new OAuthClient(config).metadata()).rejects.toThrow(/issuer does not match/);

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
      issuer: config.issuer,
      authorization_endpoint: `${config.issuer}/protocol/openid-connect/auth`,
      token_endpoint: "https://attacker.example/token",
    }), { status: 200, headers: { "Content-Type": "application/json" } })));
    await expect(new OAuthClient(config).metadata()).rejects.toThrow(/untrusted token_endpoint/);
  });
});

describe("OAuth error callback transaction binding", () => {
  function transactionStorage(state: string) {
    const values = new Map<string, string>([[
      "daily_ev_ui.oauth_tx.v1",
      JSON.stringify({
        mode: "login",
        state,
        codeVerifier: "a".repeat(64),
        createdAt: Date.now(),
      }),
    ]]);
    const storage = {
      getItem: vi.fn((key: string) => values.get(key) ?? null),
      setItem: vi.fn((key: string, value: string) => values.set(key, value)),
      removeItem: vi.fn((key: string) => values.delete(key)),
    };
    vi.stubGlobal("sessionStorage", storage);
    return { values, storage };
  }

  it("consumes only an error callback with matching live OAuth state", () => {
    const state = "11111111-1111-4111-8111-111111111111";
    const { values } = transactionStorage(state);
    const client = new OAuthClient(config);

    expect(client.consumeRedirectError(new URLSearchParams({ error: "access_denied", state }))).toBe(true);
    expect(values.has("daily_ev_ui.oauth_tx.v1")).toBe(false);
  });

  it.each([
    new URLSearchParams({ error: "access_denied" }),
    new URLSearchParams({ error: "access_denied", state: "22222222-2222-4222-8222-222222222222" }),
  ])("does not cancel the active login for unsolicited or mismatched error state", (params) => {
    const state = "11111111-1111-4111-8111-111111111111";
    const { values, storage } = transactionStorage(state);

    expect(new OAuthClient(config).consumeRedirectError(params)).toBe(false);
    expect(values.has("daily_ev_ui.oauth_tx.v1")).toBe(true);
    expect(storage.removeItem).not.toHaveBeenCalled();
  });
});

describe("token response lifecycle", () => {
  it("preserves refresh, ID-token, and scope values omitted during rotation", () => {
    const previous: TokenState = {
      accessToken: "old-access",
      refreshToken: "rotating-refresh",
      idToken: "id-token",
      tokenType: "DPoP",
      scope: "openid articles:read",
      expiresAtEpochMs: Date.now() + 60_000,
      keyPair,
    };
    const next = tokenStateFromPayload({
      access_token: "new-access",
      token_type: "DPoP",
      expires_in: 300,
    }, keyPair, previous);

    expect(next).toMatchObject({
      accessToken: "new-access",
      refreshToken: "rotating-refresh",
      idToken: "id-token",
      scope: "openid articles:read",
    });
  });

  it("fails closed on bearer token types and invalid expiry", () => {
    expect(() => tokenStateFromPayload({
      access_token: "access",
      token_type: "Bearer",
      expires_in: 300,
    }, keyPair)).toThrow(/DPoP-bound/);
    expect(() => tokenStateFromPayload({
      access_token: "access",
      token_type: "DPoP",
      expires_in: Number.NaN,
    }, keyPair)).toThrow(/expires_in/);
  });
});
