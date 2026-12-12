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
import {
  ALLOWED_ASYMMETRIC_JWT_ALGORITHMS,
  assertAllowedAsymmetricJwtAlgorithm,
  buildCanonicalDpopHtu,
  normalizeIssuerBoundJwksUri,
  normalizeOAuthPublicOrigin,
  normalizeOidcIssuer,
} from "./oidcSecurityPolicy.js";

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
  publicOrigin: string;
  audience: string;
  requiredScopes: string[];
  bypassPaths: string[];
  clockSkewSeconds: number;
  maxProofAgeSeconds: number;
  replayTtlSeconds: number;
  replayMaxPrincipals: number;
  replayMaxKeysPerPrincipal: number;
  replayMaxProofsPerPrincipal: number;
  jwksUri: string;
  jwksJson: string;
};

type PrincipalReplayPartition = {
  proofKeys: Map<string, Map<string, number>>;
};

const replayPartitions = new Map<string, PrincipalReplayPartition>();

function normalizeIssuer(raw: string): string {
  return String(raw || "").trim().replace(/\/+$/, "");
}

function normalizePathPrefix(raw: string): string {
  const value = String(raw || "").trim();
  if (!value) return "";
  if (!value.startsWith("/")) return `/${value}`;
  return value;
}

export function isOAuthPathBypassed(pathname: string, bypassPaths: string[]): boolean {
  const cleanPath = normalizePathPrefix(pathname);
  return bypassPaths.some((configuredPath) => {
    const cleanConfiguredPath = normalizePathPrefix(configuredPath);
    if (!cleanConfiguredPath) return false;
    return cleanPath === cleanConfiguredPath;
  });
}

function sha256Base64Url(value: string): string {
  return crypto.createHash("sha256").update(String(value || "")).digest("base64url");
}

function cleanupPrincipalReplayPartition(partition: PrincipalReplayPartition, nowSeconds: number): void {
  for (const [proofKey, entries] of partition.proofKeys.entries()) {
    for (const [replayKey, expiresAt] of entries.entries()) {
      if (expiresAt <= nowSeconds) entries.delete(replayKey);
    }
    if (entries.size === 0) partition.proofKeys.delete(proofKey);
  }
}

function cleanupReplayPartitions(nowSeconds: number): void {
  for (const [principalKey, partition] of replayPartitions.entries()) {
    cleanupPrincipalReplayPartition(partition, nowSeconds);
    if (partition.proofKeys.size === 0) replayPartitions.delete(principalKey);
  }
}

function principalProofCount(partition: PrincipalReplayPartition): number {
  let count = 0;
  for (const entries of partition.proofKeys.values()) count += entries.size;
  return count;
}

function registerDpopProof(args: {
  subject: string;
  clientId: string;
  tokenCnfJkt: string;
  proofJkt: string;
  jti: string;
  method: string;
  htu: string;
  nowSeconds: number;
  config: OAuthDpopConfig;
}): void {
  const {
    subject,
    clientId,
    tokenCnfJkt,
    proofJkt,
    jti,
    method,
    htu,
    nowSeconds,
    config,
  } = args;
  const principalKey = sha256Base64Url(`${subject}\0${clientId}`);
  const proofKey = sha256Base64Url(`${principalKey}\0${tokenCnfJkt}\0${proofJkt}`);
  const replayKey = sha256Base64Url(`${principalKey}\0${tokenCnfJkt}\0${proofJkt}\0${jti}\0${method}\0${htu}`);

  let principalPartition = replayPartitions.get(principalKey);
  if (principalPartition) cleanupPrincipalReplayPartition(principalPartition, nowSeconds);
  if (!principalPartition) {
    if (replayPartitions.size >= config.replayMaxPrincipals) cleanupReplayPartitions(nowSeconds);
    if (replayPartitions.size >= config.replayMaxPrincipals) {
      throw new Error("DPoP replay principal capacity exhausted");
    }
    principalPartition = { proofKeys: new Map() };
  }

  let proofPartition = principalPartition.proofKeys.get(proofKey);
  const cachedUntil = proofPartition?.get(replayKey);
  if (cachedUntil && cachedUntil > nowSeconds) {
    throw new Error("DPoP replay detected");
  }
  if (cachedUntil) proofPartition?.delete(replayKey);

  // Quotas are checked before allocating the principal/key/entry. A principal
  // can exhaust only its own active-proof budget, not another principal's.
  if (!proofPartition && principalPartition.proofKeys.size >= config.replayMaxKeysPerPrincipal) {
    throw new Error("DPoP replay proof-key quota exhausted");
  }
  if (principalProofCount(principalPartition) >= config.replayMaxProofsPerPrincipal) {
    throw new Error("DPoP replay principal proof quota exhausted");
  }

  if (!replayPartitions.has(principalKey)) replayPartitions.set(principalKey, principalPartition);
  if (!proofPartition) {
    proofPartition = new Map();
    principalPartition.proofKeys.set(proofKey, proofPartition);
  }
  proofPartition.set(replayKey, nowSeconds + config.replayTtlSeconds);
}

function parseAuthorizationDpopToken(authorizationHeader: unknown): string {
  const raw = String(authorizationHeader || "").trim();
  const [scheme, token] = raw.split(/\s+/, 2);
  if (!scheme || !token || scheme.toLowerCase() !== "dpop") {
    throw new Error("Authorization must use DPoP scheme");
  }
  return token;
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

type AccessTokenIdentity = {
  subject: string;
  clientId: string;
  issuedAt: number;
  expiresAt: number;
};

function requiredBoundedStringClaim(value: unknown, claimName: string): string {
  if (typeof value !== "string") throw new Error(`Access token ${claimName} claim is required`);
  const normalized = value.trim();
  if (!normalized || normalized.length > 256 || /[\u0000-\u001f\u007f]/.test(normalized)) {
    throw new Error(`Access token ${claimName} claim is invalid`);
  }
  return normalized;
}

function validateAccessTokenIdentity(
  payload: JWTPayload,
  config: OAuthDpopConfig,
  nowSeconds = Math.floor(Date.now() / 1000),
): AccessTokenIdentity {
  const subject = requiredBoundedStringClaim(payload.sub, "sub");
  const rawAzp = (payload as Record<string, unknown>).azp;
  const rawClientId = (payload as Record<string, unknown>).client_id;
  const azp = rawAzp == null ? "" : requiredBoundedStringClaim(rawAzp, "azp");
  const clientIdClaim = rawClientId == null ? "" : requiredBoundedStringClaim(rawClientId, "client_id");
  if (azp && clientIdClaim && azp !== clientIdClaim) {
    throw new Error("Access token client attribution claims do not match");
  }
  const clientId = azp || clientIdClaim;
  if (!clientId) throw new Error("Access token client attribution is required");

  if (typeof payload.iat !== "number" || !Number.isSafeInteger(payload.iat) || payload.iat <= 0) {
    throw new Error("Access token iat claim is required");
  }
  if (typeof payload.exp !== "number" || !Number.isSafeInteger(payload.exp) || payload.exp <= 0) {
    throw new Error("Access token exp claim is required");
  }
  if (payload.iat > nowSeconds + config.clockSkewSeconds) {
    throw new Error("Access token iat is in the future");
  }
  if (payload.exp <= payload.iat) {
    throw new Error("Access token exp must be later than iat");
  }

  return {
    subject,
    clientId,
    issuedAt: payload.iat,
    expiresAt: payload.exp,
  };
}

const AUTH_ERROR_DESCRIPTION_MAX_LENGTH = 240;

function sanitizeAuthErrorDescription(rawDetail: unknown): string {
  const detail = String(rawDetail || "Authentication failed")
    .replace(/[\u0000-\u001f\u007f"\\]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, AUTH_ERROR_DESCRIPTION_MAX_LENGTH);
  return detail || "Authentication failed";
}

function diagnosticToken(rawValue: unknown): string {
  return String(rawValue || "unknown")
    .replace(/[^A-Za-z0-9_.:-]/g, "_")
    .slice(0, 80) || "unknown";
}

function sendAuthError(reply: Response, statusCode: number, code: string, detail: string) {
  const safeCode = diagnosticToken(code);
  const safeDetail = sanitizeAuthErrorDescription(detail);
  reply.setHeader("WWW-Authenticate", `DPoP error=\"${safeCode}\", error_description=\"${safeDetail}\"`);
  reply.status(statusCode).json({ code: safeCode, detail: safeDetail });
}

function readOAuthDpopConfig(): OAuthDpopConfig {
  const issuer = normalizeIssuer(env.OAUTH2_ISSUER_URL || "");
  const jwksUriDefault = issuer ? `${issuer}/protocol/openid-connect/certs` : "";
  const legacyProofQuota = Number(env.OAUTH2_DPOP_REPLAY_CACHE_MAX_ENTRIES || 0);
  return {
    enabled: Boolean(env.OAUTH2_DPOP_ENABLED),
    issuerUrl: issuer,
    publicOrigin: String(env.OAUTH2_PUBLIC_ORIGIN || "").trim(),
    audience: String(env.OAUTH2_AUDIENCE || "").trim(),
    requiredScopes: Array.isArray(env.OAUTH2_REQUIRED_SCOPES) ? env.OAUTH2_REQUIRED_SCOPES : [],
    bypassPaths: Array.isArray(env.OAUTH2_BYPASS_PATHS) ? env.OAUTH2_BYPASS_PATHS : [],
    clockSkewSeconds: Math.max(10, Number(env.OAUTH2_CLOCK_SKEW_SECONDS || 90)),
    maxProofAgeSeconds: Math.max(10, Number(env.OAUTH2_DPOP_MAX_IAT_AGE_SECONDS || 120)),
    replayTtlSeconds: Math.max(30, Number(env.OAUTH2_DPOP_REPLAY_TTL_SECONDS || 300)),
    replayMaxPrincipals: Math.max(1, Number(env.OAUTH2_DPOP_REPLAY_MAX_PRINCIPALS || 4_096)),
    replayMaxKeysPerPrincipal: Math.max(1, Number(env.OAUTH2_DPOP_REPLAY_MAX_KEYS_PER_PRINCIPAL || 8)),
    replayMaxProofsPerPrincipal: Math.max(
      1,
      legacyProofQuota || Number(env.OAUTH2_DPOP_REPLAY_MAX_PROOFS_PER_PRINCIPAL || 256),
    ),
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

  const trustedJwksUri = normalizeIssuerBoundJwksUri({
    issuer: config.issuerUrl,
    jwksUri: config.jwksUri,
    allowHttpLoopback: env.NODE_ENV !== "production",
  });
  return createRemoteJWKSet(new URL(trustedJwksUri));
}

async function verifyDpopProof(args: {
  proofJwt: string;
  request: Request;
  accessToken: string;
  cnfJkt: string;
  subject: string;
  clientId: string;
  config: OAuthDpopConfig;
}): Promise<void> {
  const { proofJwt, request, accessToken, cnfJkt, subject, clientId, config } = args;

  const protectedHeader = decodeProtectedHeader(proofJwt);
  const alg = assertAllowedAsymmetricJwtAlgorithm(protectedHeader.alg, "DPoP proof");

  const proofJwk = protectedHeader.jwk as JWK | undefined;
  if (!proofJwk || typeof proofJwk !== "object") {
    throw new Error("DPoP proof missing jwk header");
  }

  if (protectedHeader.typ !== "dpop+jwt") {
    throw new Error("DPoP proof typ must be dpop+jwt");
  }

  const verificationKey = await importJWK(proofJwk, alg);
  const { payload } = await jwtVerify(proofJwt, verificationKey, {
    algorithms: [...ALLOWED_ASYMMETRIC_JWT_ALGORITHMS],
    clockTolerance: config.clockSkewSeconds,
  });

  const expectedHtm = String(request.method || "GET").toUpperCase();
  const actualHtm = String(payload.htm || "").toUpperCase();
  if (expectedHtm !== actualHtm) {
    throw new Error("DPoP htm mismatch");
  }

  const expectedHtu = buildCanonicalDpopHtu(
    normalizeOAuthPublicOrigin(config.publicOrigin, { allowHttpLoopback: env.NODE_ENV !== "production" }),
    String(request.originalUrl || request.url || "/"),
  );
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
  if (!jti || jti.length > 256 || /[\u0000-\u001f\u007f]/.test(jti)) {
    throw new Error("DPoP jti missing");
  }

  const expectedAth = sha256Base64Url(accessToken);
  const actualAth = String(payload.ath || "").trim();
  if (!actualAth || actualAth !== expectedAth) {
    throw new Error("DPoP ath mismatch");
  }

  const proofJkt = await calculateJwkThumbprint(proofJwk, "sha256");
  if (!proofJkt || proofJkt !== cnfJkt) {
    throw new Error("DPoP proof key does not match token cnf.jkt");
  }

  // Invalid token hashes or key bindings must not reserve a jti or consume
  // replay capacity. Register only after every proof binding has passed.
  registerDpopProof({
    subject,
    clientId,
    tokenCnfJkt: cnfJkt,
    proofJkt,
    jti,
    method: expectedHtm,
    htu: expectedHtu,
    nowSeconds,
    config,
  });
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
    if (!config.publicOrigin) return "OAUTH2_PUBLIC_ORIGIN must be set when OAUTH2_DPOP_ENABLED=true";
    if (!/^[\x21-\x7e]{1,200}$/.test(config.audience) || /(?:^|[^a-z])replace_(?:me|with)(?:_|$)/i.test(config.audience)) {
      return "OAUTH2_AUDIENCE must be set to an explicit resource audience when OAUTH2_DPOP_ENABLED=true";
    }
    if (!config.jwksUri && !config.jwksJson) return "OAUTH2_JWKS_URI or OAUTH2_JWKS_JSON must be set when OAUTH2_DPOP_ENABLED=true";
    try {
      const allowHttpLoopback = env.NODE_ENV !== "production";
      normalizeOidcIssuer(config.issuerUrl, { allowHttpLoopback });
      normalizeOAuthPublicOrigin(config.publicOrigin, { allowHttpLoopback });
      if (config.jwksUri && !config.jwksJson) {
        normalizeIssuerBoundJwksUri({
          issuer: config.issuerUrl,
          jwksUri: config.jwksUri,
          allowHttpLoopback,
        });
      }
    } catch (error) {
      return String(error instanceof Error ? error.message : error);
    }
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
    if (isOAuthPathBypassed(pathName, config.bypassPaths)) {
      next();
      return;
    }

    try {
      const accessToken = parseAuthorizationDpopToken(request.headers.authorization);
      const dpopProof = String(request.headers.dpop || "").trim();
      if (!dpopProof) {
        throw new Error("DPoP proof header is required");
      }

      const verifyOptions: { issuer: string; audience: string; clockTolerance: number } = {
        issuer: config.issuerUrl,
        audience: config.audience,
        clockTolerance: config.clockSkewSeconds,
      };

      const jwksResolver = await ensureJwksResolver();
      const { payload } = await jwtVerify(accessToken, jwksResolver, {
        ...verifyOptions,
        algorithms: [...ALLOWED_ASYMMETRIC_JWT_ALGORITHMS],
      });
      const identity = validateAccessTokenIdentity(payload, config);
      const cnfJkt = String((payload as any)?.cnf?.jkt || "").trim();
      if (!cnfJkt || cnfJkt.length > 256 || /[\u0000-\u001f\u007f]/.test(cnfJkt)) {
        throw new Error("Access token missing cnf.jkt for DPoP binding");
      }

      // Reject baseline authorization before any replay partition/key/entry can
      // be allocated. A low-scope principal cannot consume replay capacity.
      const missing = missingScopes(payload, config.requiredScopes);
      if (missing.length > 0) {
        sendAuthError(reply, 403, "insufficient_scope", `Missing required scopes: ${missing.join(", ")}`);
        return;
      }

      await verifyDpopProof({
        proofJwt: dpopProof,
        request,
        accessToken,
        cnfJkt,
        subject: identity.subject,
        clientId: identity.clientId,
        config,
      });

      request.oauth = {
        subject: identity.subject,
        clientId: identity.clientId,
        scopes: [...parseScopeSet(payload)],
        tokenIssuedAt: identity.issuedAt,
        tokenExpiresAt: identity.expiresAt,
        cnfJkt,
      };

      next();
    } catch (error) {
      const candidate = error && typeof error === "object"
        ? error as { name?: unknown; code?: unknown }
        : null;
      logger.warn(
        {
          path: String(request.originalUrl || request.url || "").slice(0, 512),
          method: diagnosticToken(request.method),
          errorName: diagnosticToken(candidate?.name),
          errorCode: diagnosticToken(candidate?.code),
          errorDetail: "[REDACTED]",
        },
        "oauth_dpop_auth_rejected",
      );
      // JOSE and proof-validation messages can contain attacker-controlled JWT
      // material. Keep diagnostics structured and redacted, and expose a fixed
      // failure description to callers.
      sendAuthError(reply, 401, "invalid_token", "OAuth DPoP authentication failed");
    }
  };
}

export type OAuthRouteScopePolicy = {
  newsWriteScope: string;
  sourcesManageScope: string;
  cpoManageScope: string;
  pipelineOperateScope: string;
  catalogManageScope: string;
  schedulerManageScope: string;
  systemOperationsScope: string;
  systemConfigScope: string;
  systemSecretsScope: string;
};

export const DEFAULT_OAUTH_ROUTE_SCOPE_POLICY: Readonly<OAuthRouteScopePolicy> = Object.freeze({
  newsWriteScope: "news:write",
  sourcesManageScope: "sources:manage",
  cpoManageScope: "cpo:manage",
  pipelineOperateScope: "pipeline:operate",
  catalogManageScope: "catalog:manage",
  schedulerManageScope: "scheduler:manage",
  systemOperationsScope: "system:operations",
  systemConfigScope: "system:config",
  systemSecretsScope: "system:secrets",
});

type OAuthScopeAuthorizationOptions = {
  enabled?: boolean;
  policy?: OAuthRouteScopePolicy;
};

function normalizedAuthorizationPath(rawPath: string): string {
  const rawPathName = String(rawPath || "/").split("?", 1)[0] || "/";
  const pathName = (
    rawPathName.length > 1 ? rawPathName.replace(/\/+$/, "") : rawPathName
  ).toLowerCase();
  return pathName === "/api" ? "/" : pathName.startsWith("/api/") ? pathName.slice(4) : pathName;
}

function isRouteGroup(pathName: string, root: string): boolean {
  return pathName === root || pathName.startsWith(`${root}/`);
}

function normalizedConfiguredScope(rawScope: string, name: string): string {
  const scope = String(rawScope || "").trim();
  // RFC 6749 scope-token excludes spaces, double quotes, and backslashes. This
  // also makes configured values safe to include in an auth challenge after
  // the common response sanitizer has applied its length bound.
  if (!/^[\x21\x23-\x5b\x5d-\x7e]{1,200}$/.test(scope)) {
    throw new Error(`${name} must be a non-empty OAuth scope token of at most 200 characters`);
  }
  return scope;
}

function configuredOAuthRouteScopePolicy(): OAuthRouteScopePolicy {
  return {
    newsWriteScope: normalizedConfiguredScope(env.OAUTH2_NEWS_WRITE_SCOPE, "OAUTH2_NEWS_WRITE_SCOPE"),
    sourcesManageScope: normalizedConfiguredScope(env.OAUTH2_SOURCES_MANAGE_SCOPE, "OAUTH2_SOURCES_MANAGE_SCOPE"),
    cpoManageScope: normalizedConfiguredScope(env.OAUTH2_CPO_MANAGE_SCOPE, "OAUTH2_CPO_MANAGE_SCOPE"),
    pipelineOperateScope: normalizedConfiguredScope(env.OAUTH2_PIPELINE_OPERATE_SCOPE, "OAUTH2_PIPELINE_OPERATE_SCOPE"),
    catalogManageScope: normalizedConfiguredScope(env.OAUTH2_CATALOG_MANAGE_SCOPE, "OAUTH2_CATALOG_MANAGE_SCOPE"),
    schedulerManageScope: normalizedConfiguredScope(env.OAUTH2_SCHEDULER_MANAGE_SCOPE, "OAUTH2_SCHEDULER_MANAGE_SCOPE"),
    systemOperationsScope: normalizedConfiguredScope(env.OAUTH2_SYSTEM_OPERATIONS_SCOPE, "OAUTH2_SYSTEM_OPERATIONS_SCOPE"),
    systemConfigScope: normalizedConfiguredScope(env.OAUTH2_SYSTEM_CONFIG_SCOPE, "OAUTH2_SYSTEM_CONFIG_SCOPE"),
    systemSecretsScope: normalizedConfiguredScope(env.OAUTH2_SYSTEM_SECRETS_SCOPE, "OAUTH2_SYSTEM_SECRETS_SCOPE"),
  };
}

export function requiredOAuthScopesForRequest(
  method: string,
  rawPath: string,
  policy: OAuthRouteScopePolicy,
): string[] {
  // Express routing is case-insensitive unless explicitly configured
  // otherwise. Match that behavior so path casing cannot bypass a privileged
  // route classification.
  const pathName = normalizedAuthorizationPath(rawPath);
  const normalizedMethod = String(method || "GET").toUpperCase();
  if (normalizedMethod === "OPTIONS") return [];

  if (
    pathName === "/health/verbose"
    || pathName === "/metrics"
    || pathName === "/system/metrics"
    || pathName === "/system/recovery"
  ) {
    return [policy.systemOperationsScope];
  }

  // These read paths expose privileged operational state, so they require their
  // domain scope even when the HTTP method itself is safe. The global scopes
  // verified by createOAuthDpopAuthMiddleware remain additive.
  if (isRouteGroup(pathName, "/system/secrets") || isRouteGroup(pathName, "/oauth/x") || isRouteGroup(pathName, "/vault")) {
    return [policy.systemSecretsScope];
  }
  if (isRouteGroup(pathName, "/system/config") || isRouteGroup(pathName, "/den/config") || pathName === "/auth/policy") {
    return [policy.systemConfigScope];
  }
  if (isRouteGroup(pathName, "/scheduler/jobs")) {
    return [policy.schedulerManageScope];
  }
  if (isRouteGroup(pathName, "/catalog")) {
    return [policy.catalogManageScope];
  }
  if (
    isRouteGroup(pathName, "/pipeline")
    || isRouteGroup(pathName, "/den/pipeline")
    || isRouteGroup(pathName, "/media/video")
    || isRouteGroup(pathName, "/media-pipeline")
    || isRouteGroup(pathName, "/cpo-pricing-engine/pipeline")
    || isRouteGroup(pathName, "/system/logs")
    || pathName === "/cpo-pricing-engine/scaling"
  ) {
    return [policy.pipelineOperateScope];
  }
  if (isRouteGroup(pathName, "/cpo-pricing-engine/source-configs")) {
    return [policy.cpoManageScope];
  }
  if (pathName === "/x/preview" || pathName === "/x/api-request") {
    return [policy.sourcesManageScope];
  }

  const unsafeMethod = !["GET", "HEAD"].includes(normalizedMethod);
  if (!unsafeMethod) return [];

  // Internal-session lifecycle is already protected by DPoP plus the internal
  // credential/token check. It is not an editorial mutation.
  if (pathName === "/authenticate" || pathName === "/logout") return [];

  if (isRouteGroup(pathName, "/sources") || isRouteGroup(pathName, "/scraper-improvements")) {
    return [policy.sourcesManageScope];
  }
  if (isRouteGroup(pathName, "/cpo-pricing-engine")) {
    return [policy.cpoManageScope];
  }

  // Article, newsletter, deduplication, and local editorial-model mutations
  // use the normal news write scope unless a more privileged route matched.
  return [policy.newsWriteScope];
}

export function createOAuthScopeAuthorizationMiddleware(options: OAuthScopeAuthorizationOptions = {}) {
  const enabled = options.enabled ?? env.OAUTH2_DPOP_ENABLED;
  const policy = options.policy ?? (enabled ? configuredOAuthRouteScopePolicy() : DEFAULT_OAUTH_ROUTE_SCOPE_POLICY);

  return function oauthScopeAuthorizationMiddleware(request: Request, reply: Response, next: NextFunction) {
    if (!enabled) {
      next();
      return;
    }
    if (!request.oauth) {
      sendAuthError(reply, 401, "invalid_token", "Authenticated OAuth context is required");
      return;
    }
    const required = requiredOAuthScopesForRequest(
      request.method,
      request.originalUrl || request.url || request.path,
      policy,
    );
    const granted = new Set(request.oauth.scopes);
    const missing = required.filter((scope) => !granted.has(scope));
    if (missing.length > 0) {
      sendAuthError(reply, 403, "insufficient_scope", `Missing required scopes: ${missing.join(", ")}`);
      return;
    }
    next();
  };
}
