export interface XOAuthRuntimeConfig {
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
}

export interface XOAuthTokenSet {
  accessToken: string;
  refreshToken?: string;
  expiresInSeconds: number;
  scopes: string[];
  tokenType: string;
}

export interface XOAuthConnection {
  status: "active";
  accountId: string;
  username: string;
  scopes: string[];
  tokenType: string;
  accessToken: string;
  refreshToken: string;
  accessTokenExpiresAt: Date;
  connectedAt: Date;
  refreshedAt: Date | null;
}

export interface XOAuthRepositoryPort {
  saveAttempt(attempt: {
    stateHash: string;
    codeVerifier: string;
    expiresAt: Date;
  }): Promise<void>;
  consumeAttempt(stateHash: string, now: Date): Promise<{ codeVerifier: string } | null>;
  loadConnection(): Promise<XOAuthConnection | null>;
  saveConnection(connection: XOAuthConnection): Promise<void>;
  disconnect(now: Date): Promise<void>;
}

export interface XOAuthProviderPort {
  authorizationUrl(args: XOAuthRuntimeConfig & {
    scopes: readonly string[];
    state: string;
    codeVerifier: string;
  }): Promise<string>;
  exchangeCode(args: XOAuthRuntimeConfig & {
    code: string;
    codeVerifier: string;
    scopes: readonly string[];
  }): Promise<XOAuthTokenSet>;
  refreshAccessToken(args: XOAuthRuntimeConfig & {
    refreshToken: string;
    scopes: readonly string[];
  }): Promise<XOAuthTokenSet>;
  getMe(accessToken: string): Promise<{ id: string; username: string }>;
  createPost(accessToken: string, text: string): Promise<{ id: string }>;
  getPost(accessToken: string, postId: string): Promise<{ id: string } | null>;
}
