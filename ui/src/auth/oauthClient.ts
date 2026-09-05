import type { UiAuthConfig } from "./config";
import { createDpopProof, generateDpopKeyPair, type DpopKeyPair } from "./dpop";

const TX_STORAGE_KEY = "daily_ev_ui.oauth_tx.v1";
const TX_TTL_MS = 10 * 60 * 1000;

type OAuthTransaction = {
  mode: "login" | "register";
  state: string;
  codeVerifier: string;
  createdAt: number;
};

export type OidcMetadata = {
  issuer: string;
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
    const parsed = JSON.parse(raw) as Partial<OAuthTransaction>;
    const createdAt = Number(parsed.createdAt);
    const now = Date.now();
    const valid = (parsed.mode === "login" || parsed.mode === "register")
      && typeof parsed.state === "string"
      && /^[0-9a-f-]{36}$/i.test(parsed.state)
      && typeof parsed.codeVerifier === "string"
      && /^[A-Za-z0-9._~-]{43,128}$/.test(parsed.codeVerifier)
      && Number.isFinite(createdAt)
      && createdAt <= now + 60_000
      && now - createdAt <= TX_TTL_MS;
    if (!valid) {
      storageClearTransaction();
      return null;
    }
    return parsed as OAuthTransaction;
  } catch {
    storageClearTransaction();
    return null;
  }
}

function storageSetTransaction(value: OAuthTransaction) {
  sessionStorage.setItem(TX_STORAGE_KEY, JSON.stringify(value));
}

function storageClearTransaction() {
  sessionStorage.removeItem(TX_STORAGE_KEY);
}

function normalizedIssuer(value: string): string {
  return String(value || "").trim().replace(/\/+$/, "");
}

function trustedProviderEndpoint(rawValue: unknown, issuer: string, label: string): string {
  const value = String(rawValue || "").trim();
  if (!value) throw new Error(`OIDC discovery omitted ${label}.`);

  let endpoint: URL;
  try {
    endpoint = new URL(value);
  } catch {
    throw new Error(`OIDC discovery returned an invalid ${label}.`);
  }
  const issuerUrl = new URL(issuer);
  if (
    endpoint.protocol !== issuerUrl.protocol
    || endpoint.origin !== issuerUrl.origin
    || endpoint.username
    || endpoint.password
    || endpoint.hash
  ) {
    throw new Error(`OIDC discovery returned an untrusted ${label}.`);
  }
  return endpoint.toString();
}

export function tokenStateFromPayload(
  payload: OAuthTokenPayload,
  keyPair: DpopKeyPair,
  previous?: TokenState,
): TokenState {
  const accessToken = String(payload.access_token || "").trim();
  const tokenType = String(payload.token_type || "").trim();
  const expiresInSeconds = Number(payload.expires_in);
  if (!accessToken) throw new Error("Token endpoint did not return access_token.");
  if (tokenType.toLowerCase() !== "dpop") {
    throw new Error("Token endpoint did not return a DPoP-bound token type.");
  }
  if (!Number.isFinite(expiresInSeconds) || expiresInSeconds <= 0 || expiresInSeconds > 86_400) {
    throw new Error("Token endpoint returned an invalid expires_in value.");
  }
  return {
    accessToken,
    refreshToken: payload.refresh_token === undefined
      ? String(previous?.refreshToken || "")
      : String(payload.refresh_token || ""),
    idToken: payload.id_token === undefined
      ? String(previous?.idToken || "")
      : String(payload.id_token || ""),
    tokenType,
    scope: payload.scope === undefined
      ? String(previous?.scope || "")
      : String(payload.scope || ""),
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
      const response = await fetch(discoveryUrl, {
        method: "GET",
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
        referrerPolicy: "no-referrer",
      });
      if (!response.ok) {
        throw new Error(`OIDC discovery failed (${response.status})`);
      }
      const payload = await response.json() as Record<string, unknown>;
      const expectedIssuer = normalizedIssuer(this.config.issuer);
      if (normalizedIssuer(String(payload.issuer || "")) !== expectedIssuer) {
        throw new Error("OIDC discovery issuer does not match the configured issuer.");
      }
      return {
        issuer: expectedIssuer,
        authorization_endpoint: trustedProviderEndpoint(
          payload.authorization_endpoint,
          expectedIssuer,
          "authorization_endpoint",
        ),
        token_endpoint: trustedProviderEndpoint(payload.token_endpoint, expectedIssuer, "token_endpoint"),
        end_session_endpoint: payload.end_session_endpoint
          ? trustedProviderEndpoint(payload.end_session_endpoint, expectedIssuer, "end_session_endpoint")
          : undefined,
        registration_endpoint: payload.registration_endpoint
          ? trustedProviderEndpoint(payload.registration_endpoint, expectedIssuer, "registration_endpoint")
          : undefined,
      };
    })().catch((error) => {
      // Do not permanently cache transient discovery failures.
      this.metadataPromise = null;
      throw error;
    });
    return this.metadataPromise;
  }

  async redirectToAuthorize(mode: "login" | "register") {
    const metadata = await this.metadata();
    const state = crypto.randomUUID();
    const codeVerifier = createCodeVerifier();
    const codeChallenge = await createCodeChallenge(codeVerifier);

    storageSetTransaction({
      mode,
      state,
      codeVerifier,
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
      storageClearTransaction();
      throw new Error("OAuth state mismatch.");
    }

    // Consume the browser-side transaction before any network operation. A failed
    // exchange requires a new login and cannot replay the stored PKCE verifier.
    storageClearTransaction();

    const metadata = await this.metadata();
    const body = new URLSearchParams();
    body.set("grant_type", "authorization_code");
    body.set("client_id", this.config.clientId);
    body.set("redirect_uri", this.config.redirectUri);
    body.set("code", code);
    body.set("code_verifier", tx.codeVerifier);

    const keyPair = await generateDpopKeyPair();
    const tokenPayload = await this.postToken(metadata.token_endpoint, body, keyPair);

    return tokenStateFromPayload(tokenPayload, keyPair);
  }

  consumeRedirectError(search: URLSearchParams): boolean {
    if (!String(search.get("error") || "").trim()) return false;
    const tx = storageGetTransaction();
    const state = String(search.get("state") || "").trim();
    if (!tx || !state || state !== tx.state) return false;
    storageClearTransaction();
    return true;
  }

  async refreshToken(previous: TokenState): Promise<TokenState> {
    const metadata = await this.metadata();
    const body = new URLSearchParams();
    body.set("grant_type", "refresh_token");
    body.set("client_id", this.config.clientId);
    body.set("refresh_token", previous.refreshToken);

    const tokenPayload = await this.postToken(metadata.token_endpoint, body, previous.keyPair);
    return tokenStateFromPayload(tokenPayload, previous.keyPair, previous);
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
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
        referrerPolicy: "no-referrer",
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
      // Do not reflect an untrusted identity-provider response body into the UI.
      throw new Error(`Token endpoint failed (${response.status}).`);
    }

    const payload = (await response.json()) as OAuthTokenPayload;
    if (!payload.access_token) {
      throw new Error("Token endpoint did not return access_token.");
    }
    return payload;
  }
}
