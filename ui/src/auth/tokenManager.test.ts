import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DpopKeyPair } from "./dpop";
import type { OAuthClient, TokenState } from "./oauthClient";

vi.mock("./dpop", () => ({
  createDpopProof: vi.fn().mockResolvedValue("signed-dpop-proof"),
}));

import { ApiTokenManager } from "./tokenManager";

const keyPair = {
  alg: "ES256",
  privateKey: {} as CryptoKey,
  publicJwk: {},
} satisfies DpopKeyPair;

function state(accessToken: string, overrides: Partial<TokenState> = {}): TokenState {
  return {
    accessToken,
    refreshToken: "refresh-token",
    idToken: "id-token",
    tokenType: "DPoP",
    scope: "openid articles:read",
    expiresAtEpochMs: Date.now() + 300_000,
    keyPair,
    ...overrides,
  };
}

function oauthMock(refreshToken: (previous: TokenState) => Promise<TokenState>): OAuthClient {
  return { refreshToken } as unknown as OAuthClient;
}

beforeEach(() => {
  vi.stubGlobal("window", { location: { origin: "https://dashboard.example.test" } });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("ApiTokenManager refresh lifecycle", () => {
  it("uses one refresh request for concurrent callers", async () => {
    let resolveRefresh!: (value: TokenState) => void;
    const pending = new Promise<TokenState>((resolve) => { resolveRefresh = resolve; });
    const refreshToken = vi.fn(() => pending);
    const manager = new ApiTokenManager(oauthMock(refreshToken), "https://api.example.test");
    manager.tokenState = state("expired", { expiresAtEpochMs: Date.now() - 1 });

    const callers = [
      manager.ensureActiveToken(),
      manager.ensureActiveToken(),
      manager.ensureActiveToken(),
    ];
    resolveRefresh(state("rotated"));

    await expect(Promise.all(callers)).resolves.toEqual(["rotated", "rotated", "rotated"]);
    expect(refreshToken).toHaveBeenCalledTimes(1);
  });

  it("forces refresh after a rejected but unexpired access token", async () => {
    const refreshToken = vi.fn(async () => state("rotated-access"));
    const manager = new ApiTokenManager(oauthMock(refreshToken), "https://api.example.test");
    manager.tokenState = state("rejected-access");
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const response = await manager.authorizeApiFetch("https://api.example.test/api/articles/page");

    expect(response.status).toBe(200);
    expect(refreshToken).toHaveBeenCalledTimes(1);
    const firstHeaders = fetchMock.mock.calls[0][1]?.headers as Headers;
    const secondHeaders = fetchMock.mock.calls[1][1]?.headers as Headers;
    expect(firstHeaders.get("Authorization")).toBe("DPoP rejected-access");
    expect(secondHeaders.get("Authorization")).toBe("DPoP rotated-access");
  });

  it("does not send credentials to a different origin", async () => {
    const manager = new ApiTokenManager(oauthMock(vi.fn()), "https://api.example.test");
    manager.tokenState = state("access");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(manager.authorizeApiFetch("https://attacker.example/collect")).rejects.toThrow(
      /unconfigured API origin/,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps OAuth DPoP and an internal operator session in separate headers", async () => {
    const manager = new ApiTokenManager(oauthMock(vi.fn()), "https://api.example.test");
    manager.tokenState = state("oauth-access");
    const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await manager.authorizeApiFetch(
      "https://api.example.test/api/system/config",
      { method: "GET" },
      { internalSessionToken: "internal-session" },
    );

    const [, init] = fetchMock.mock.calls[0] as unknown as [unknown, RequestInit];
    const headers = init.headers as Headers;
    expect(headers.get("Authorization")).toBe("DPoP oauth-access");
    expect(headers.get("DPoP")).toBe("signed-dpop-proof");
    expect(headers.get("X-Internal-Authorization")).toBe("Bearer internal-session");
    expect(init).toMatchObject({
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
    });
  });

  it("fails closed on redirects instead of forwarding custom credential headers", async () => {
    const manager = new ApiTokenManager(oauthMock(vi.fn()), "https://api.example.test");
    manager.tokenState = state("oauth-access");
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      expect(init.redirect).toBe("error");
      throw new TypeError("redirect mode is set to error");
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(manager.authorizeApiFetch(
      "https://api.example.test/api/system/config",
      undefined,
      { internalSessionToken: "must-not-forward" },
    )).rejects.toThrow(/redirect mode/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not resurrect a session cleared during refresh", async () => {
    let resolveRefresh!: (value: TokenState) => void;
    const pending = new Promise<TokenState>((resolve) => { resolveRefresh = resolve; });
    const manager = new ApiTokenManager(oauthMock(() => pending), "https://api.example.test");
    manager.tokenState = state("expired", { expiresAtEpochMs: Date.now() - 1 });

    const refresh = manager.ensureActiveToken();
    manager.clear();
    resolveRefresh(state("must-not-return"));

    await expect(refresh).rejects.toThrow(/session ended/);
    expect(manager.tokenState).toBeNull();
  });
});
