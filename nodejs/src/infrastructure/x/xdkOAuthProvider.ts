import { Client, OAuth2 } from "@xdevplatform/xdk";
import { env } from "../../config/env.js";
import type {
  XOAuthProviderPort,
  XOAuthRuntimeConfig,
  XOAuthTokenSet,
} from "../../services/xOAuth/ports.js";

function oauth(config: XOAuthRuntimeConfig, scopes: readonly string[]): OAuth2 {
  return new OAuth2({
    clientId: config.clientId,
    clientSecret: config.clientSecret,
    redirectUri: config.redirectUri,
    scope: [...scopes],
  });
}

function tokenSet(token: {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
  scope?: string;
  token_type: string;
}): XOAuthTokenSet {
  return {
    accessToken: String(token.access_token || ""),
    refreshToken: token.refresh_token ? String(token.refresh_token) : undefined,
    expiresInSeconds: Number(token.expires_in || 0),
    scopes: String(token.scope || "").split(/\s+/).filter(Boolean),
    tokenType: String(token.token_type || "bearer").toLowerCase(),
  };
}

function client(accessToken: string): Client {
  return new Client({
    accessToken,
    timeout: env.REQUEST_TIMEOUT_SECONDS * 1000,
    retry: false,
    maxRetries: 0,
  });
}

export class XdkOAuthProvider implements XOAuthProviderPort {
  async authorizationUrl(args: XOAuthRuntimeConfig & {
    scopes: readonly string[];
    state: string;
    codeVerifier: string;
  }): Promise<string> {
    const handler = oauth(args, args.scopes);
    await handler.setPkceParameters(args.codeVerifier);
    return handler.getAuthorizationUrl(args.state);
  }

  async exchangeCode(args: XOAuthRuntimeConfig & {
    code: string;
    codeVerifier: string;
    scopes: readonly string[];
  }): Promise<XOAuthTokenSet> {
    return tokenSet(await oauth(args, args.scopes).exchangeCode(args.code, args.codeVerifier));
  }

  async refreshAccessToken(args: XOAuthRuntimeConfig & {
    refreshToken: string;
    scopes: readonly string[];
  }): Promise<XOAuthTokenSet> {
    return tokenSet(await oauth(args, args.scopes).refreshToken(args.refreshToken));
  }

  async getMe(accessToken: string): Promise<{ id: string; username: string }> {
    const response = await client(accessToken).users.getMe();
    return {
      id: String(response.data?.id || ""),
      username: String(response.data?.username || ""),
    };
  }

  async createPost(accessToken: string, text: string): Promise<{ id: string }> {
    const response = await client(accessToken).posts.create({ text });
    return { id: String(response.data?.id || "") };
  }

  async getPost(accessToken: string, postId: string): Promise<{ id: string } | null> {
    const response = await client(accessToken).posts.getById(postId);
    return response.data?.id ? { id: String(response.data.id) } : null;
  }
}
