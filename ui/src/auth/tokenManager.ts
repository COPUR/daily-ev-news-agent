import { createDpopProof } from "./dpop";
import type { OAuthClient, TokenState } from "./oauthClient";

export class ApiTokenManager {
  private oauth: OAuthClient;
  private readonly apiOrigin: string;
  private state: TokenState | null;
  private resourceNonce = "";
  private refreshPromise: Promise<string> | null = null;

  constructor(oauth: OAuthClient, apiBaseUrl: string) {
    this.oauth = oauth;
    const configuredApi = new URL(apiBaseUrl, window.location.origin);
    if (!["http:", "https:"].includes(configuredApi.protocol) || configuredApi.username || configuredApi.password) {
      throw new Error("Configured API URL is not eligible for authenticated requests.");
    }
    this.apiOrigin = configuredApi.origin;
    this.state = null;
  }

  get tokenState(): TokenState | null {
    return this.state;
  }

  set tokenState(next: TokenState | null) {
    this.state = next;
    if (!next) this.resourceNonce = "";
  }

  clear() {
    this.tokenState = null;
  }

  async consumeAuthorizationCallback(searchParams: URLSearchParams): Promise<boolean> {
    const next = await this.oauth.handleRedirectCallback(searchParams);
    if (!next) return false;
    this.tokenState = next;
    return true;
  }

  private async refreshActiveToken(rejectedAccessToken?: string): Promise<string> {
    const current = this.tokenState;
    if (!current) {
      throw new Error("No token session. Please login.");
    }

    // A concurrent request may already have rotated the access/refresh token.
    if (rejectedAccessToken && current.accessToken !== rejectedAccessToken) {
      return current.accessToken;
    }

    if (!current.refreshToken) {
      throw new Error("Token expired and refresh token is missing. Please login again.");
    }

    if (this.refreshPromise) return this.refreshPromise;
    const refreshState = current;
    this.refreshPromise = (async () => {
      const refreshed = await this.oauth.refreshToken(refreshState);
      if (this.tokenState === refreshState || this.tokenState?.accessToken === refreshState.accessToken) {
        this.tokenState = refreshed;
      }
      if (!this.tokenState) {
        throw new Error("Token session ended while refresh was in progress.");
      }
      return this.tokenState.accessToken;
    })().finally(() => {
      this.refreshPromise = null;
    });
    return this.refreshPromise;
  }

  async ensureActiveToken(minValiditySeconds = 45): Promise<string> {
    const current = this.tokenState;
    if (!current) {
      throw new Error("No token session. Please login.");
    }

    const expiresSoon = current.expiresAtEpochMs <= Date.now() + minValiditySeconds * 1000;
    if (!expiresSoon) {
      return current.accessToken;
    }
    return this.refreshActiveToken(current.accessToken);
  }

  async authorizeApiFetch(
    pathOrUrl: string,
    init?: RequestInit,
    options: { internalSessionToken?: string } = {},
  ): Promise<Response> {
    const current = this.tokenState;
    if (!current) {
      throw new Error("No token session. Please login.");
    }

    const requestUrl = new URL(pathOrUrl, window.location.origin).toString();
    if (new URL(requestUrl).origin !== this.apiOrigin) {
      throw new Error("Refusing to send OAuth/DPoP credentials to an unconfigured API origin.");
    }
    const send = async (accessToken: string, nonce?: string) => {
      const tokenState = this.tokenState;
      if (!tokenState) throw new Error("No token session. Please login.");
      const dpopProof = await createDpopProof({
        keyPair: tokenState.keyPair,
        htm: String(init?.method || "GET").toUpperCase(),
        htu: requestUrl,
        accessToken,
        nonce,
      });

      const headers = new Headers(init?.headers || {});
      headers.set("Authorization", `DPoP ${accessToken}`);
      headers.set("DPoP", dpopProof);
      const internalSessionToken = String(options.internalSessionToken || "").trim();
      if (internalSessionToken) {
        headers.set("X-Internal-Authorization", `Bearer ${internalSessionToken}`);
      }

      return fetch(requestUrl, {
        ...init,
        headers,
        redirect: "error",
        credentials: "omit",
        cache: "no-store",
        referrerPolicy: "no-referrer",
      });
    };

    let accessToken = await this.ensureActiveToken();
    let response = await send(accessToken, this.resourceNonce || undefined);

    const nonceHeader = String(response.headers.get("DPoP-Nonce") || "").trim();
    if ((response.status === 400 || response.status === 401) && nonceHeader) {
      this.resourceNonce = nonceHeader;
      response = await send(accessToken, this.resourceNonce);
    }

    if (response.status === 401 && this.tokenState?.refreshToken) {
      accessToken = await this.refreshActiveToken(accessToken);
      response = await send(accessToken, this.resourceNonce || undefined);
    }

    return response;
  }
}
