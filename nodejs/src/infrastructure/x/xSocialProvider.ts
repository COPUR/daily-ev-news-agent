import { createHash } from "node:crypto";
import type {
  ProviderRuntimeConfig,
  ProviderTokenSet,
  SocialAuthProvider,
} from "../../services/socialVault/ports.js";
import { XdkOAuthProvider } from "./xdkOAuthProvider.js";

function sha256Base64Url(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("base64url");
}

export class XSocialAuthProvider implements SocialAuthProvider {
  readonly providerId = "x" as const;
  readonly displayName = "X (@steerF0cus)";
  readonly authKind = "oauth2_pkce" as const;
  readonly requiredScopes = ["tweet.read", "tweet.write", "users.read", "offline.access"] as const;
  readonly allowedScopes = [
    "tweet.read",
    "tweet.write",
    "users.read",
    "offline.access",
    "media.write",
  ] as const;
  readonly budgetPolicy = {
    testCapUsd: 0.5,
    totalCapUsd: 2.8,
    rateLimitPolicyRef: "x_free_or_payg_v1",
  };

  constructor(private readonly xdk: XdkOAuthProvider = new XdkOAuthProvider()) {}

  async startConnect(
    args: ProviderRuntimeConfig & {
      scopes: readonly string[];
      state: string;
      codeChallenge: string;
      codeVerifier?: string;
    },
  ): Promise<string> {
    if (args.codeVerifier) {
      return this.xdk.authorizationUrl({
        ...args,
        codeVerifier: args.codeVerifier,
      });
    }
    const url = new URL("https://x.com/i/oauth2/authorize");
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", args.clientId);
    url.searchParams.set("redirect_uri", args.redirectUri);
    url.searchParams.set("scope", args.scopes.join(" "));
    url.searchParams.set("state", args.state);
    url.searchParams.set("code_challenge", args.codeChallenge || sha256Base64Url(args.state));
    url.searchParams.set("code_challenge_method", "S256");
    return url.toString();
  }

  async exchangeCode(
    args: ProviderRuntimeConfig & {
      code: string;
      codeVerifier: string;
      scopes: readonly string[];
    },
  ): Promise<ProviderTokenSet> {
    return this.xdk.exchangeCode(args);
  }

  async refreshToken(
    args: ProviderRuntimeConfig & {
      refreshToken: string;
      scopes: readonly string[];
    },
  ): Promise<ProviderTokenSet> {
    return this.xdk.refreshAccessToken(args);
  }

  async fetchAccountProfile(accessToken: string): Promise<{
    accountId: string;
    accountHandle: string;
  }> {
    const me = await this.xdk.getMe(accessToken);
    return {
      accountId: me.id,
      accountHandle: me.username.startsWith("@") ? me.username : `@${me.username}`,
    };
  }

  async revokeToken(args: ProviderRuntimeConfig & { token: string }): Promise<void> {
    const body = new URLSearchParams({
      token: args.token,
      client_id: args.clientId,
    });
    const headers: Record<string, string> = {
      "Content-Type": "application/x-www-form-urlencoded",
    };
    if (args.clientSecret) {
      const basic = Buffer.from(`${args.clientId}:${args.clientSecret}`, "utf8").toString("base64");
      headers.Authorization = `Basic ${basic}`;
    }
    await fetch("https://api.x.com/2/oauth2/revoke", {
      method: "POST",
      headers,
      body,
      signal: AbortSignal.timeout(15_000),
    });
  }
}
