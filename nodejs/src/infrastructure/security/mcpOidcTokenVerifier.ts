import {
  createLocalJWKSet,
  createRemoteJWKSet,
  jwtVerify,
  type JSONWebKeySet,
  type JWTPayload,
} from "jose";
import type { OAuthTokenVerifier } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import {
  ALLOWED_ASYMMETRIC_JWT_ALGORITHMS,
  normalizeIssuerBoundJwksUri,
  normalizeOidcIssuer,
} from "../../security/oidcSecurityPolicy.js";

type JwksResolver = ReturnType<typeof createLocalJWKSet> | ReturnType<typeof createRemoteJWKSet>;

export type McpOidcVerifierConfig = {
  issuer: string;
  audience: string;
  resource: string;
  jwksUri?: string;
  jwksJson?: string;
  clockToleranceSeconds?: number;
  allowHttpLoopback?: boolean;
};

function scopes(payload: JWTPayload): string[] {
  if (payload.scope != null && typeof payload.scope !== "string") {
    throw new Error("MCP access token scope claim is invalid.");
  }
  if (payload.scp != null && (!Array.isArray(payload.scp) || payload.scp.some((value) => typeof value !== "string"))) {
    throw new Error("MCP access token scp claim is invalid.");
  }
  const values = [
    ...String(payload.scope || "").split(/\s+/),
    ...(Array.isArray(payload.scp) ? payload.scp : []),
  ];
  const normalized = [...new Set(values.map((value) => value.trim()).filter(Boolean))].sort();
  if (normalized.length > 128 || normalized.some((value) => !/^[\x21\x23-\x5b\x5d-\x7e]{1,200}$/.test(value))) {
    throw new Error("MCP access token scopes are invalid or exceed policy bounds.");
  }
  return normalized;
}

function boundedIdentityClaim(value: unknown, name: string, required: boolean): string {
  if (value == null && !required) return "";
  if (typeof value !== "string") throw new Error(`MCP access token ${name} claim is invalid.`);
  const normalized = value.trim();
  if (!normalized || normalized.length > 256 || /[\u0000-\u001f\u007f]/.test(normalized)) {
    throw new Error(`MCP access token ${name} claim is invalid.`);
  }
  return normalized;
}

export class McpOidcTokenVerifier implements OAuthTokenVerifier {
  private readonly issuer: string;
  private readonly audience: string;
  private readonly resource: URL;
  private readonly resolver: JwksResolver;
  private readonly clockToleranceSeconds: number;

  constructor(config: McpOidcVerifierConfig) {
    this.issuer = normalizeOidcIssuer(config.issuer, {
      allowHttpLoopback: config.allowHttpLoopback === true,
    });
    this.audience = String(config.audience || "").trim();
    this.resource = new URL(config.resource);
    this.clockToleranceSeconds = Math.max(10, Number(config.clockToleranceSeconds || 90));
    if (!this.issuer || !this.audience) throw new Error("MCP OIDC issuer and audience are required.");
    if (this.resource.username || this.resource.password || this.resource.hash) {
      throw new Error("MCP OAuth resource URL must not contain credentials or a fragment.");
    }
    if (config.jwksJson) {
      this.resolver = createLocalJWKSet(JSON.parse(config.jwksJson) as JSONWebKeySet);
    } else {
      const uri = String(config.jwksUri || "").trim();
      if (!uri) throw new Error("MCP OIDC JWKS URI or inline JWKS is required.");
      const trustedJwksUri = normalizeIssuerBoundJwksUri({
        issuer: this.issuer,
        jwksUri: uri,
        allowHttpLoopback: config.allowHttpLoopback === true,
      });
      this.resolver = createRemoteJWKSet(new URL(trustedJwksUri));
    }
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const value = String(token || "").trim();
    if (!value) throw new Error("MCP access token is required.");
    if (value.length > 16_384) throw new Error("MCP access token exceeds the accepted size.");
    const { payload } = await jwtVerify(value, this.resolver, {
      issuer: this.issuer,
      audience: this.audience,
      algorithms: [...ALLOWED_ASYMMETRIC_JWT_ALGORITHMS],
      clockTolerance: this.clockToleranceSeconds,
    });
    const subject = boundedIdentityClaim(payload.sub, "sub", true);
    const azp = boundedIdentityClaim(payload.azp, "azp", false);
    const clientIdClaim = boundedIdentityClaim(payload.client_id, "client_id", false);
    if (azp && clientIdClaim && azp !== clientIdClaim) {
      throw new Error("MCP access token client attribution claims disagree.");
    }
    const clientId = azp || clientIdClaim;
    if (!clientId || !Number.isFinite(Number(payload.iat)) || !Number.isFinite(Number(payload.exp))) {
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
