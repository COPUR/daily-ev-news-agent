import type { UiAuthConfig } from "./config";
import { createDpopProof, generateDpopKeyPair, type DpopKeyPair } from "./dpop";

const TX_STORAGE_KEY = "daily_ev_ui.oauth_tx.v1";

type OAuthTransaction = {
  mode: "login" | "register";
  state: string;
  codeVerifier: string;
  keyPair: DpopKeyPair;
  createdAt: number;
};

export type OidcMetadata = {
  authorization_endpoint: string;
  token_endpoint: string;
  end_session_endpoint?: string;
  registration_endpoint?: string;
};

export type OAuthTokenPayload = {
  access_token: string;
  token_type: string;
  expires_in: number;
  refresh_token?: string;
  id_token?: string;
  scope?: string;
};

export type TokenState = {
  accessToken: string;
  refreshToken: string;
  idToken: string;
  tokenType: string;
  scope: string;
  expiresAtEpochMs: number;
  keyPair: DpopKeyPair;
};

function base64Url(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}

function createCodeVerifier(): string {
  return base64Url(randomBytes(48));
}

async function createCodeChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64Url(new Uint8Array(digest));
}

function storageGetTransaction(): OAuthTransaction | null {
  const raw = sessionStorage.getItem(TX_STORAGE_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as OAuthTransaction;
  } catch {
    return null;
  }
}

function storageSetTransaction(value: OAuthTransaction) {
  sessionStorage.setItem(TX_STORAGE_KEY, JSON.stringify(value));
}

function storageClearTransaction() {
  sessionStorage.removeItem(TX_STORAGE_KEY);
}

function asTokenState(payload: OAuthTokenPayload, keyPair: DpopKeyPair): TokenState {
  const expiresInSeconds = Math.max(30, Number(payload.expires_in || 300));
  return {
    accessToken: String(payload.access_token || ""),
    refreshToken: String(payload.refresh_token || ""),
    idToken: String(payload.id_token || ""),
    tokenType: String(payload.token_type || "DPoP"),
    scope: String(payload.scope || ""),
    expiresAtEpochMs: Date.now() + expiresInSeconds * 1000,
    keyPair,
  };
}

export class OAuthClient {
  private config: UiAuthConfig;
  private metadataPromise: Promise<OidcMetadata> | null = null;
  private tokenNonce = "";

  constructor(config: UiAuthConfig) {
    this.config = config;
  }

  async metadata(): Promise<OidcMetadata> {
    if (this.metadataPromise) return this.metadataPromise;
    this.metadataPromise = (async () => {
      const discoveryUrl = `${this.config.issuer}/.well-known/openid-configuration`;
      const response = await fetch(discoveryUrl, { method: "GET" });
      if (!response.ok) {
        throw new Error(`OIDC discovery failed (${response.status})`);
      }
      const payload = await response.json();
      return {
        authorization_endpoint: String(payload.authorization_endpoint || `${this.config.issuer}/protocol/openid-connect/auth`),
        token_endpoint: String(payload.token_endpoint || `${this.config.issuer}/protocol/openid-connect/token`),
        end_session_endpoint: payload.end_session_endpoint
          ? String(payload.end_session_endpoint)
          : `${this.config.issuer}/protocol/openid-connect/logout`,
        registration_endpoint: payload.registration_endpoint
          ? String(payload.registration_endpoint)
          : `${this.config.issuer}/protocol/openid-connect/registrations`,
      };
    })();
    return this.metadataPromise;
  }

  async redirectToAuthorize(mode: "login" | "register") {
    const metadata = await this.metadata();
    const state = crypto.randomUUID();
    const codeVerifier = createCodeVerifier();
    const codeChallenge = await createCodeChallenge(codeVerifier);
    const keyPair = await generateDpopKeyPair();

    storageSetTransaction({
      mode,
      state,
      codeVerifier,
      keyPair,
      createdAt: Date.now(),
    });

    const authorizeUrl = new URL(metadata.authorization_endpoint);
    authorizeUrl.searchParams.set("response_type", "code");
    authorizeUrl.searchParams.set("client_id", this.config.clientId);
    authorizeUrl.searchParams.set("redirect_uri", this.config.redirectUri);
    authorizeUrl.searchParams.set("scope", this.config.scopes);
    authorizeUrl.searchParams.set("state", state);
    authorizeUrl.searchParams.set("code_challenge", codeChallenge);
    authorizeUrl.searchParams.set("code_challenge_method", "S256");
    if (mode === "register") {
      authorizeUrl.searchParams.set("kc_action", "register");
    }

    window.location.assign(authorizeUrl.toString());
  }

  async handleRedirectCallback(search: URLSearchParams): Promise<TokenState | null> {
    const code = String(search.get("code") || "").trim();
    if (!code) return null;

    const tx = storageGetTransaction();
    if (!tx) {
      throw new Error("Missing OAuth transaction state. Retry login.");
    }

    const state = String(search.get("state") || "").trim();
    if (!state || state !== tx.state) {
      throw new Error("OAuth state mismatch.");
    }

    const metadata = await this.metadata();
    const body = new URLSearchParams();
    body.set("grant_type", "authorization_code");
    body.set("client_id", this.config.clientId);
    body.set("redirect_uri", this.config.redirectUri);
    body.set("code", code);
    body.set("code_verifier", tx.codeVerifier);

    const tokenPayload = await this.postToken(metadata.token_endpoint, body, tx.keyPair);
    storageClearTransaction();

    return asTokenState(tokenPayload, tx.keyPair);
  }

  async refreshToken(refreshToken: string, keyPair: DpopKeyPair): Promise<TokenState> {
    const metadata = await this.metadata();
    const body = new URLSearchParams();
    body.set("grant_type", "refresh_token");
    body.set("client_id", this.config.clientId);
    body.set("refresh_token", refreshToken);

    const tokenPayload = await this.postToken(metadata.token_endpoint, body, keyPair);
    return asTokenState(tokenPayload, keyPair);
  }

  async buildLogoutUrl(idTokenHint: string): Promise<string> {
    const metadata = await this.metadata();
    const url = new URL(metadata.end_session_endpoint || `${this.config.issuer}/protocol/openid-connect/logout`);
    if (idTokenHint) url.searchParams.set("id_token_hint", idTokenHint);
    url.searchParams.set("post_logout_redirect_uri", this.config.postLogoutRedirectUri);
    url.searchParams.set("client_id", this.config.clientId);
    return url.toString();
  }

  private async postToken(tokenEndpoint: string, body: URLSearchParams, keyPair: DpopKeyPair): Promise<OAuthTokenPayload> {
    const htu = tokenEndpoint;
    const send = async (nonce?: string) => {
      const dpop = await createDpopProof({
        keyPair,
        htm: "POST",
        htu,
        nonce,
      });
      return fetch(tokenEndpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          DPoP: dpop,
        },
        body,
      });
    };

    let response = await send(this.tokenNonce || undefined);
    const nonceHeader = String(response.headers.get("DPoP-Nonce") || "").trim();
    if ((response.status === 400 || response.status === 401) && nonceHeader) {
      this.tokenNonce = nonceHeader;
      response = await send(this.tokenNonce);
    }

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Token endpoint failed (${response.status}): ${text || "unknown"}`);
    }

    const payload = (await response.json()) as OAuthTokenPayload;
    if (!payload.access_token) {
      throw new Error("Token endpoint did not return access_token.");
    }
    return payload;
  }
}
