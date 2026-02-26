import crypto from "node:crypto";
import { URL } from "node:url";
import type { NextFunction, Request, Response } from "express";
import {
  calculateJwkThumbprint,
  createLocalJWKSet,
  createRemoteJWKSet,
  decodeProtectedHeader,
  importJWK,
  jwtVerify,
  type JWK,
  type JSONWebKeySet,
  type JWTPayload,
} from "jose";
import { env } from "../config/env.js";
import { logger } from "../utils/logger.js";

type OAuthDpopAuthContext = {
  subject: string;
  clientId: string;
  scopes: string[];
  tokenIssuedAt: number | null;
  tokenExpiresAt: number | null;
  cnfJkt: string;
};

declare global {
  namespace Express {
    interface Request {
      oauth?: OAuthDpopAuthContext;
    }
  }
}

type JwksResolver = ReturnType<typeof createLocalJWKSet> | ReturnType<typeof createRemoteJWKSet>;

type OAuthDpopConfig = {
  enabled: boolean;
  issuerUrl: string;
  audience: string;
  requiredScopes: string[];
  bypassPaths: string[];
  clockSkewSeconds: number;
  maxProofAgeSeconds: number;
  replayTtlSeconds: number;
  jwksUri: string;
  jwksJson: string;
};

const replayCache = new Map<string, number>();

function normalizeIssuer(raw: string): string {
  return String(raw || "").trim().replace(/\/+$/, "");
}

function normalizePathPrefix(raw: string): string {
  const value = String(raw || "").trim();
  if (!value) return "";
  if (!value.startsWith("/")) return `/${value}`;
  return value;
}

function isPathBypassed(pathname: string, bypassPaths: string[]): boolean {
  const cleanPath = normalizePathPrefix(pathname);
  return bypassPaths.some((prefix) => {
    const cleanPrefix = normalizePathPrefix(prefix);
    if (!cleanPrefix) return false;
    return cleanPath === cleanPrefix || cleanPath.startsWith(cleanPrefix.endsWith("/") ? cleanPrefix : `${cleanPrefix}/`);
  });
}

function sha256Base64Url(value: string): string {
  return crypto.createHash("sha256").update(String(value || "")).digest("base64url");
}

function cleanupReplayCache(nowSeconds: number) {
  if (replayCache.size < 4096) return;
  for (const [key, expiresAt] of replayCache.entries()) {
    if (expiresAt <= nowSeconds) replayCache.delete(key);
  }
}

function parseAuthorizationDpopToken(authorizationHeader: unknown): string {
  const raw = String(authorizationHeader || "").trim();
  const [scheme, token] = raw.split(/\s+/, 2);
  if (!scheme || !token || scheme.toLowerCase() !== "dpop") {
    throw new Error("Authorization must use DPoP scheme");
  }
  return token;
}

function requestAbsoluteTarget(request: Request): string {
  const forwardedProto = String(request.headers["x-forwarded-proto"] || "").split(",")[0]?.trim();
  const protocol = forwardedProto || request.protocol || "http";
  const host = String(request.headers.host || "").trim();
  if (!host) {
    throw new Error("Host header is required for DPoP validation");
  }
  const originalUrl = String(request.originalUrl || request.url || "/");
  const url = new URL(`${protocol}://${host}${originalUrl}`);
  url.hash = "";
  url.search = "";
  return url.toString();
}

function parseScopeSet(payload: JWTPayload): Set<string> {
  const rawScope = String(payload.scope || "").trim();
  if (!rawScope) return new Set();
  return new Set(rawScope.split(/\s+/).map((item) => item.trim()).filter(Boolean));
}

function missingScopes(payload: JWTPayload, requiredScopes: string[]): string[] {
  if (!requiredScopes.length) return [];
  const current = parseScopeSet(payload);
  return requiredScopes.filter((scope) => !current.has(scope));
}

function sendAuthError(reply: Response, statusCode: number, code: string, detail: string) {
  reply.setHeader("WWW-Authenticate", `DPoP error=\"${code}\", error_description=\"${detail}\"`);
  reply.status(statusCode).json({ code, detail });
}

function readOAuthDpopConfig(): OAuthDpopConfig {
  const issuer = normalizeIssuer(env.OAUTH2_ISSUER_URL || "");
  const jwksUriDefault = issuer ? `${issuer}/protocol/openid-connect/certs` : "";
  return {
    enabled: Boolean(env.OAUTH2_DPOP_ENABLED),
    issuerUrl: issuer,
    audience: String(env.OAUTH2_AUDIENCE || "").trim(),
    requiredScopes: Array.isArray(env.OAUTH2_REQUIRED_SCOPES) ? env.OAUTH2_REQUIRED_SCOPES : [],
    bypassPaths: Array.isArray(env.OAUTH2_BYPASS_PATHS) ? env.OAUTH2_BYPASS_PATHS : [],
    clockSkewSeconds: Math.max(10, Number(env.OAUTH2_CLOCK_SKEW_SECONDS || 90)),
    maxProofAgeSeconds: Math.max(10, Number(env.OAUTH2_DPOP_MAX_IAT_AGE_SECONDS || 120)),
    replayTtlSeconds: Math.max(30, Number(env.OAUTH2_DPOP_REPLAY_TTL_SECONDS || 300)),
    jwksUri: String(env.OAUTH2_JWKS_URI || jwksUriDefault || "").trim(),
    jwksJson: String(env.OAUTH2_JWKS_JSON || "").trim(),
  };
}

async function createJwksResolver(config: OAuthDpopConfig): Promise<JwksResolver> {
  if (config.jwksJson) {
    const parsed = JSON.parse(config.jwksJson) as JSONWebKeySet;
    return createLocalJWKSet(parsed);
  }

  if (!config.jwksUri) {
    throw new Error("OAUTH2_JWKS_URI is required when OAUTH2_DPOP_ENABLED=true");
  }

  return createRemoteJWKSet(new URL(config.jwksUri));
}

async function verifyDpopProof(args: {
  proofJwt: string;
  request: Request;
  accessToken: string;
  cnfJkt: string;
  config: OAuthDpopConfig;
}): Promise<void> {
  const { proofJwt, request, accessToken, cnfJkt, config } = args;

  const protectedHeader = decodeProtectedHeader(proofJwt);
  const alg = String(protectedHeader.alg || "").trim();
  if (!alg || alg.toLowerCase() === "none") {
    throw new Error("DPoP proof missing valid alg");
  }

  const proofJwk = protectedHeader.jwk as JWK | undefined;
  if (!proofJwk || typeof proofJwk !== "object") {
    throw new Error("DPoP proof missing jwk header");
  }

  if (protectedHeader.typ && String(protectedHeader.typ).toLowerCase() !== "dpop+jwt") {
    throw new Error("DPoP proof typ must be dpop+jwt");
  }

  const verificationKey = await importJWK(proofJwk, alg);
  const { payload } = await jwtVerify(proofJwt, verificationKey, {
    clockTolerance: config.clockSkewSeconds,
  });

  const expectedHtm = String(request.method || "GET").toUpperCase();
  const actualHtm = String(payload.htm || "").toUpperCase();
  if (expectedHtm !== actualHtm) {
    throw new Error("DPoP htm mismatch");
  }

  const expectedHtu = requestAbsoluteTarget(request);
  const actualHtu = String(payload.htu || "").trim();
  if (!actualHtu || actualHtu !== expectedHtu) {
    throw new Error("DPoP htu mismatch");
  }

  const iat = Number(payload.iat);
  if (!Number.isFinite(iat)) {
    throw new Error("DPoP iat missing");
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - iat) > config.maxProofAgeSeconds + config.clockSkewSeconds) {
    throw new Error("DPoP iat out of allowed range");
  }

  const jti = String(payload.jti || "").trim();
  if (!jti) {
    throw new Error("DPoP jti missing");
  }

  cleanupReplayCache(nowSeconds);
  const replayKey = `${jti}:${expectedHtm}:${expectedHtu}`;
  const cachedUntil = replayCache.get(replayKey);
  if (cachedUntil && cachedUntil > nowSeconds) {
    throw new Error("DPoP replay detected");
  }
  replayCache.set(replayKey, nowSeconds + config.replayTtlSeconds);

  const expectedAth = sha256Base64Url(accessToken);
  const actualAth = String(payload.ath || "").trim();
  if (!actualAth || actualAth !== expectedAth) {
    throw new Error("DPoP ath mismatch");
  }

  const proofJkt = await calculateJwkThumbprint(proofJwk, "sha256");
  if (!proofJkt || proofJkt !== cnfJkt) {
    throw new Error("DPoP proof key does not match token cnf.jkt");
  }
}

export function createOAuthDpopAuthMiddleware() {
  const config = readOAuthDpopConfig();
  let jwksResolverPromise: Promise<JwksResolver> | null = null;

  const ensureJwksResolver = () => {
    if (!jwksResolverPromise) {
      jwksResolverPromise = createJwksResolver(config);
    }
    return jwksResolverPromise;
  };

  const configurationError = (() => {
    if (!config.enabled) return "";
    if (!config.issuerUrl) return "OAUTH2_ISSUER_URL must be set when OAUTH2_DPOP_ENABLED=true";
    if (!config.jwksUri && !config.jwksJson) return "OAUTH2_JWKS_URI or OAUTH2_JWKS_JSON must be set when OAUTH2_DPOP_ENABLED=true";
    return "";
  })();

  if (configurationError) {
    logger.error({ configurationError }, "oauth_dpop_configuration_invalid");
  }

  return async function oauthDpopAuthMiddleware(request: Request, reply: Response, next: NextFunction) {
    if (!config.enabled) {
      next();
      return;
    }

    if (configurationError) {
      sendAuthError(reply, 503, "server_error", configurationError);
      return;
    }

    const pathName = String(request.path || request.originalUrl || "").split("?")[0];
    if (isPathBypassed(pathName, config.bypassPaths)) {
      next();
      return;
    }

    try {
      const accessToken = parseAuthorizationDpopToken(request.headers.authorization);
      const dpopProof = String(request.headers.dpop || "").trim();
      if (!dpopProof) {
        throw new Error("DPoP proof header is required");
      }

      const verifyOptions: { issuer: string; audience?: string; clockTolerance: number } = {
        issuer: config.issuerUrl,
        clockTolerance: config.clockSkewSeconds,
      };
      if (config.audience) {
        verifyOptions.audience = config.audience;
      }

      const jwksResolver = await ensureJwksResolver();
      const { payload } = await jwtVerify(accessToken, jwksResolver, verifyOptions);
      const cnfJkt = String((payload as any)?.cnf?.jkt || "").trim();
      if (!cnfJkt) {
        throw new Error("Access token missing cnf.jkt for DPoP binding");
      }

      await verifyDpopProof({
        proofJwt: dpopProof,
        request,
        accessToken,
        cnfJkt,
        config,
      });

      const missing = missingScopes(payload, config.requiredScopes);
      if (missing.length > 0) {
        sendAuthError(reply, 403, "insufficient_scope", `Missing required scopes: ${missing.join(", ")}`);
        return;
      }

      request.oauth = {
        subject: String(payload.sub || ""),
        clientId: String(payload.azp || payload.client_id || ""),
        scopes: [...parseScopeSet(payload)],
        tokenIssuedAt: Number.isFinite(Number(payload.iat)) ? Number(payload.iat) : null,
        tokenExpiresAt: Number.isFinite(Number(payload.exp)) ? Number(payload.exp) : null,
        cnfJkt,
      };

      next();
    } catch (error) {
      const message = String(error instanceof Error ? error.message : error);
      logger.warn(
        {
          path: String(request.originalUrl || request.url || ""),
          method: request.method,
          error: message,
        },
        "oauth_dpop_auth_rejected",
      );
      sendAuthError(reply, 401, "invalid_token", message);
    }
  };
}
