import {
  createLocalJWKSet,
  createRemoteJWKSet,
  jwtVerify,
  type JSONWebKeySet,
  type JWTPayload,
} from "jose";
import type { OAuthTokenVerifier } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";

type JwksResolver = ReturnType<typeof createLocalJWKSet> | ReturnType<typeof createRemoteJWKSet>;

export type McpOidcVerifierConfig = {
  issuer: string;
  audience: string;
  resource: string;
  jwksUri?: string;
  jwksJson?: string;
  clockToleranceSeconds?: number;
};

function scopes(payload: JWTPayload): string[] {
  const values = [
    ...String(payload.scope || "").split(/\s+/),
    ...(Array.isArray(payload.scp) ? payload.scp.map(String) : []),
  ];
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))].sort();
}

export class McpOidcTokenVerifier implements OAuthTokenVerifier {
  private readonly issuer: string;
  private readonly audience: string;
  private readonly resource: URL;
  private readonly resolver: JwksResolver;
  private readonly clockToleranceSeconds: number;

  constructor(config: McpOidcVerifierConfig) {
    this.issuer = String(config.issuer || "").trim().replace(/\/+$/, "");
    this.audience = String(config.audience || "").trim();
    this.resource = new URL(config.resource);
    this.clockToleranceSeconds = Math.max(10, Number(config.clockToleranceSeconds || 90));
    if (!this.issuer || !this.audience) throw new Error("MCP OIDC issuer and audience are required.");
    if (config.jwksJson) {
      this.resolver = createLocalJWKSet(JSON.parse(config.jwksJson) as JSONWebKeySet);
    } else {
      const uri = String(config.jwksUri || "").trim();
      if (!uri) throw new Error("MCP OIDC JWKS URI or inline JWKS is required.");
      this.resolver = createRemoteJWKSet(new URL(uri));
    }
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const value = String(token || "").trim();
    if (!value) throw new Error("MCP access token is required.");
    const { payload } = await jwtVerify(value, this.resolver, {
      issuer: this.issuer,
      audience: this.audience,
      clockTolerance: this.clockToleranceSeconds,
    });
    const subject = String(payload.sub || "").trim();
    const clientId = String(payload.azp || payload.client_id || "").trim();
    if (!subject || !clientId || !Number.isFinite(Number(payload.exp))) {
      throw new Error("MCP access token is missing subject, client, or expiry claims.");
    }
    return {
      token: value,
      clientId,
      scopes: scopes(payload),
      expiresAt: Number(payload.exp),
      resource: this.resource,
      extra: { subject },
    };
  }
}
