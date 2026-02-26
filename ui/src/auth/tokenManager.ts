import { createDpopProof } from "./dpop";
import type { OAuthClient, TokenState } from "./oauthClient";

const TOKEN_STORAGE_KEY = "daily_ev_ui.oauth_tokens.v1";

export class ApiTokenManager {
  private oauth: OAuthClient;
  private state: TokenState | null;
  private resourceNonce = "";

  constructor(oauth: OAuthClient) {
    this.oauth = oauth;
    this.state = this.loadFromStorage();
  }

  get tokenState(): TokenState | null {
    return this.state;
  }

  set tokenState(next: TokenState | null) {
    this.state = next;
    if (!next) {
      sessionStorage.removeItem(TOKEN_STORAGE_KEY);
      return;
    }
    sessionStorage.setItem(TOKEN_STORAGE_KEY, JSON.stringify(next));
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

  async ensureActiveToken(minValiditySeconds = 45): Promise<string> {
    const current = this.tokenState;
    if (!current) {
      throw new Error("No token session. Please login.");
    }

    const expiresSoon = current.expiresAtEpochMs <= Date.now() + minValiditySeconds * 1000;
    if (!expiresSoon) {
      return current.accessToken;
    }

    if (!current.refreshToken) {
      throw new Error("Token expired and refresh token is missing. Please login again.");
    }

    const refreshed = await this.oauth.refreshToken(current.refreshToken, current.keyPair);
    this.tokenState = refreshed;
    return refreshed.accessToken;
  }

  async authorizeApiFetch(pathOrUrl: string, init?: RequestInit): Promise<Response> {
    const current = this.tokenState;
    if (!current) {
      throw new Error("No token session. Please login.");
    }

    const requestUrl = new URL(pathOrUrl, window.location.origin).toString();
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

      return fetch(requestUrl, {
        ...init,
        headers,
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
      accessToken = await this.ensureActiveToken(0);
      response = await send(accessToken, this.resourceNonce || undefined);
    }

    return response;
  }

  private loadFromStorage(): TokenState | null {
    const raw = sessionStorage.getItem(TOKEN_STORAGE_KEY);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as TokenState;
      if (!parsed?.accessToken) return null;
      return parsed;
    } catch {
      return null;
    }
  }
}
