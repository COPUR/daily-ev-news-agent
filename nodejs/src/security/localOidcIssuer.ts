import crypto from "node:crypto";
import { Router } from "express";
import { exportJWK, SignJWT, type JWK } from "jose";

export type LocalOidcIssuerConfig = {
  authMode: "legacy" | "local-issuer" | "oidc";
  nodeEnv: string;
  publicBaseUrl: string;
  audience: string;
  tokenTtlSeconds?: number;
};

export type LocalOidcIssuer = {
  issuerUrl: string;
  audience: string;
  jwksUri: string;
  getJwks(): Promise<{ keys: JWK[] }>;
  issueToken(args: { subject: string; scopes?: string[] }): Promise<string>;
};

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]); // 12f-allow: loopback origin validator set

export function isLoopbackOrigin(rawUrl: string): boolean {
  try {
    const parsed = new URL(String(rawUrl || "").trim());
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function createLocalOidcIssuer(config: LocalOidcIssuerConfig): LocalOidcIssuer {
  const issuerUrl = String(config.publicBaseUrl || "").trim().replace(/\/+$/, "");
  if (config.authMode === "local-issuer" && config.nodeEnv === "production" && !isLoopbackOrigin(issuerUrl)) {
    throw new Error("AUTH_MODE=local-issuer is forbidden in production with a non-loopback PUBLIC_BASE_URL");
  }

  const keyPair = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const kid = `local-rsa-${crypto.randomBytes(6).toString("hex")}`;
  const ttlSeconds = Math.max(60, Math.min(Number(config.tokenTtlSeconds ?? 900), 10_800));
  let cachedPublicJwk: JWK | null = null;

  return {
    issuerUrl,
    audience: config.audience,
    jwksUri: `${issuerUrl}/jwks.json`,
    async getJwks() {
      if (!cachedPublicJwk) {
        const jwk = await exportJWK(keyPair.publicKey);
        cachedPublicJwk = { ...jwk, use: "sig", alg: "RS256", kid };
      }
      return { keys: [cachedPublicJwk] };
    },
    async issueToken(args) {
      const scopes = Array.isArray(args.scopes) && args.scopes.length
        ? args.scopes
        : ["openid", "profile", "email", "news:write", "sources:manage", "pipeline:operate"];
      return new SignJWT({
        sub: String(args.subject || "").trim(),
        scope: scopes.join(" "),
      })
        .setProtectedHeader({ alg: "RS256", typ: "JWT", kid })
        .setIssuer(issuerUrl)
        .setAudience(config.audience)
        .setJti(crypto.randomUUID())
        .setIssuedAt()
        .setExpirationTime(`${ttlSeconds}s`)
        .sign(keyPair.privateKey);
    },
  };
}

export function createLocalOidcDiscoveryRouter(issuer: LocalOidcIssuer): Router {
  const router = Router();

  router.get("/.well-known/openid-configuration", (_req, reply) => {
    reply.json({
      issuer: issuer.issuerUrl,
      jwks_uri: issuer.jwksUri,
      authorization_endpoint: `${issuer.issuerUrl}/auth/passkeys/authentication/options`,
      token_endpoint: `${issuer.issuerUrl}/authenticate`,
      response_types_supported: ["token", "id_token"],
      subject_types_supported: ["public"],
      id_token_signing_alg_values_supported: ["RS256"],
    });
  });

  router.get("/jwks.json", async (_req, reply) => {
    reply.json(await issuer.getJwks());
  });

  return router;
}
