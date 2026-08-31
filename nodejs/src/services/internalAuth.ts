import { createHash, createHmac, randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import net from "node:net";
import type { Request } from "express";
import { InternalAuthTokenModel } from "../infrastructure/mongodb/models.js";
import { env } from "../config/env.js";
import { redactSensitive } from "../utils/redact.js";
import { logger } from "../utils/logger.js";

type JwtHeader = {
  alg: "HS256";
  typ: "JWT";
};

type JwtPayload = {
  sub: string;
  jti: string;
  iss: string;
  aud: string;
  iat: number;
  exp: number;
};

type InternalAuthConfig = {
  username: string;
  password: string | null;
  passwordHash: string | null;
  jwtSecret: string;
  tokenTtlSeconds: number;
  maxFailedAttempts: number;
  lockoutSeconds: number;
  minResponseMs: number;
  rateLimitWindowSeconds: number;
  rateLimitMaxRequests: number;
  rateLimitBlockSeconds: number;
  requirePrivateNetwork: boolean;
  issuer: string;
  audience: string;
};

export type InternalAuthContext = {
  username: string;
  jti: string;
  issuedAt: string;
  expiresAt: string;
};

export type InternalAuthAuthenticateResult = {
  token: string;
  tokenType: "Bearer";
  expiresInSeconds: number;
  issuedAt: string;
  expiresAt: string;
};

export type InternalAuthTokenSessionPolicy = {
  tokenTtlSeconds: number;
  maxFailedAttempts: number;
  lockoutSeconds: number;
  minResponseMs: number;
  rateLimitWindowSeconds: number;
  rateLimitMaxRequests: number;
  rateLimitBlockSeconds: number;
  requirePrivateNetwork: boolean;
  issuer: string;
  audience: string;
  jwtAlgorithm: "HS256";
  singleActiveSessionPerUser: true;
  revokePreviousTokenOnAuthenticate: true;
  revokeTokenOnLogout: true;
  validateTokenHashAgainstStore: true;
};

export class InternalAuthError extends Error {
  statusCode: number;
  code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(String(redactSensitive(message)));
    this.name = "InternalAuthError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

function safeString(value: unknown): string {
  return String(value ?? "").trim();
}

function headerValue(value: unknown): string {
  if (Array.isArray(value)) return safeString(value[0] ?? "");
  return safeString(value);
}

function normalizeIp(rawValue: string): string {
  let value = safeString(rawValue);
  if (!value) return "";
  if (value.includes(",")) {
    value = value.split(",")[0]?.trim() || "";
  }
  if (value.startsWith("[") && value.endsWith("]")) {
    value = value.slice(1, -1);
  }
  if (value.startsWith("::ffff:")) {
    value = value.slice("::ffff:".length);
  }
  const zoneIdx = value.indexOf("%");
  if (zoneIdx > 0) {
    value = value.slice(0, zoneIdx);
  }
  return value;
}

function isPrivateOrLoopbackIp(rawIp: string): boolean {
  const ip = normalizeIp(rawIp);
  if (!ip) return false;
  const version = net.isIP(ip);
  if (version === 4) {
    const parts = ip.split(".").map((part) => Number(part));
    if (parts.length !== 4 || parts.some((part) => Number.isNaN(part) || part < 0 || part > 255)) return false;
    if (parts[0] === 10) return true;
    if (parts[0] === 127) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    return false;
  }
  if (version === 6) {
    const lower = ip.toLowerCase();
    if (lower === "::1") return true;
    if (lower.startsWith("fc") || lower.startsWith("fd")) return true;
    if (lower.startsWith("fe8") || lower.startsWith("fe9") || lower.startsWith("fea") || lower.startsWith("feb")) return true;
    return false;
  }
  return false;
}

function extractRequestMetadata(request?: Request): RequestMetadata {
  const xForwardedFor = headerValue(request?.headers?.["x-forwarded-for"]);
  const requestIp = headerValue((request as any)?.ip);
  const socketIp = headerValue((request as any)?.socket?.remoteAddress || (request as any)?.connection?.remoteAddress);
  const clientIp = normalizeIp(xForwardedFor) || normalizeIp(requestIp) || normalizeIp(socketIp) || "unknown";
  const requestId = headerValue(request?.headers?.["x-request-id"]) || randomUUID();
  const userAgent = headerValue(request?.headers?.["user-agent"]) || "unknown";
  return { clientIp, requestId, userAgent };
}

function safeEqualBuffer(left: Buffer, right: Buffer): boolean {
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function safeEqualString(left: string, right: string): boolean {
  return safeEqualBuffer(Buffer.from(left), Buffer.from(right));
}

function b64urlEncode(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}

function b64urlDecode(value: string): string {
  return Buffer.from(value, "base64url").toString("utf8");
}

function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function parseJsonObject(value: string, label: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`${label} is not a JSON object`);
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    throw new InternalAuthError(
      401,
      "token_invalid",
      `Malformed JWT ${label}: ${String(error instanceof Error ? error.message : error)}`,
    );
  }
}

function currentUnix(): number {
  return Math.floor(Date.now() / 1000);
}

type AuthLockState = {
  failedAttempts: number;
  lockUntilMs: number;
};

type AuthRateState = {
  windowStartMs: number;
  requestCount: number;
  blockUntilMs: number;
};

export type RequestMetadata = {
  clientIp: string;
  requestId: string;
  userAgent: string;
};

const authLockState = new Map<string, AuthLockState>();
const authRateState = new Map<string, AuthRateState>();
const AUTH_RATE_STATE_CLEANUP_THRESHOLD = 50;

function lockStateKey(config: InternalAuthConfig): string {
  return config.username.toLowerCase();
}

function sleep(ms: number) {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function enforceMinAuthResponse(startedAtMs: number, minResponseMs: number) {
  const minMs = Math.max(0, Number(minResponseMs || 0));
  if (!minMs) return;
  const elapsedMs = Date.now() - startedAtMs;
  if (elapsedMs < minMs) {
    await sleep(minMs - elapsedMs);
  }
}

function lockRemainingMs(config: InternalAuthConfig): number {
  const state = authLockState.get(lockStateKey(config));
  if (!state) return 0;
  return Math.max(0, state.lockUntilMs - Date.now());
}

function registerFailedAttempt(config: InternalAuthConfig, metadata?: RequestMetadata) {
  const key = lockStateKey(config);
  const current = authLockState.get(key) || { failedAttempts: 0, lockUntilMs: 0 };
  const nextFailedAttempts = current.failedAttempts + 1;
  const shouldLock = nextFailedAttempts >= config.maxFailedAttempts;
  const nextState: AuthLockState = {
    failedAttempts: shouldLock ? 0 : nextFailedAttempts,
    lockUntilMs: shouldLock ? Date.now() + config.lockoutSeconds * 1000 : current.lockUntilMs,
  };
  authLockState.set(key, nextState);
  logger.warn(
    {
      username: config.username,
      failedAttempts: nextFailedAttempts,
      lockApplied: shouldLock,
      lockoutSeconds: shouldLock ? config.lockoutSeconds : 0,
      clientIp: metadata?.clientIp || "unknown",
      requestId: metadata?.requestId || "n/a",
    },
    "internal_auth_failed_attempt",
  );
}

function resetFailedAttempts(config: InternalAuthConfig) {
  authLockState.delete(lockStateKey(config));
}

function rateStateKey(metadata: RequestMetadata): string {
  const clientIp = normalizeIp(metadata.clientIp);
  return clientIp || "unknown";
}

function clearExpiredRateStates(nowMs: number) {
  if (authRateState.size <= AUTH_RATE_STATE_CLEANUP_THRESHOLD) return;
  for (const [key, value] of authRateState.entries()) {
    const inactiveWindow = nowMs - value.windowStartMs > 24 * 60 * 60 * 1000;
    if (inactiveWindow && value.blockUntilMs <= nowMs) {
      authRateState.delete(key);
    }
  }
}

function enforceNetworkPolicy(config: InternalAuthConfig, metadata: RequestMetadata) {
  if (!config.requirePrivateNetwork) return;
  if (metadata.clientIp === "unknown") {
    logger.warn({ requestId: metadata.requestId }, "internal_auth_network_unknown");
    return;
  }
  if (!isPrivateOrLoopbackIp(metadata.clientIp)) {
    logger.warn(
      {
        clientIp: metadata.clientIp,
        requestId: metadata.requestId,
      },
      "internal_auth_network_denied",
    );
    throw new InternalAuthError(403, "auth_forbidden_network", "Client IP is outside private network range");
  }
}

function enforceRequestRateLimit(config: InternalAuthConfig, metadata: RequestMetadata) {
  if (metadata.clientIp === "unknown") return;
  const nowMs = Date.now();
  clearExpiredRateStates(nowMs);
  const key = rateStateKey(metadata);
  const current = authRateState.get(key) || {
    windowStartMs: nowMs,
    requestCount: 0,
    blockUntilMs: 0,
  };

  if (current.blockUntilMs > nowMs) {
    const retryAfterSeconds = Math.ceil((current.blockUntilMs - nowMs) / 1000);
    logger.warn(
      {
        clientIp: metadata.clientIp,
        requestId: metadata.requestId,
        retryAfterSeconds,
      },
      "internal_auth_rate_limited",
    );
    throw new InternalAuthError(
      429,
      "auth_rate_limited",
      `Authentication rate limit exceeded for client IP. Retry in ${retryAfterSeconds}s`,
    );
  }

  const windowMs = config.rateLimitWindowSeconds * 1000;
  const nextState: AuthRateState = { ...current };
  if (nowMs - nextState.windowStartMs >= windowMs) {
    nextState.windowStartMs = nowMs;
    nextState.requestCount = 0;
    nextState.blockUntilMs = 0;
  }

  nextState.requestCount += 1;
  if (nextState.requestCount > config.rateLimitMaxRequests) {
    nextState.blockUntilMs = nowMs + config.rateLimitBlockSeconds * 1000;
    authRateState.set(key, nextState);
    const retryAfterSeconds = Math.ceil((nextState.blockUntilMs - nowMs) / 1000);
    logger.warn(
      {
        clientIp: metadata.clientIp,
        requestId: metadata.requestId,
        rateLimitWindowSeconds: config.rateLimitWindowSeconds,
        rateLimitMaxRequests: config.rateLimitMaxRequests,
        retryAfterSeconds,
      },
      "internal_auth_rate_limit_exceeded",
    );
    throw new InternalAuthError(
      429,
      "auth_rate_limited",
      `Authentication rate limit exceeded for client IP. Retry in ${retryAfterSeconds}s`,
    );
  }

  authRateState.set(key, nextState);
}

function loadConfig(): InternalAuthConfig {
  const username = safeString(env.INTERNAL_AUTH_USERNAME);
  const password = safeString(env.INTERNAL_AUTH_PASSWORD);
  const passwordHash = safeString(env.INTERNAL_AUTH_PASSWORD_HASH);
  const jwtSecret = safeString(env.INTERNAL_AUTH_JWT_SECRET);
  const issuer = safeString(env.INTERNAL_AUTH_ISSUER) || "daily-ev-news-agent.internal";
  const audience = safeString(env.INTERNAL_AUTH_AUDIENCE) || "internal-api";
  const tokenTtlSeconds = Math.max(60, Math.min(Number(env.INTERNAL_AUTH_TOKEN_TTL_SECONDS ?? 10_800), 86_400));
  const maxFailedAttempts = Math.max(1, Math.min(Number(env.INTERNAL_AUTH_MAX_FAILED_ATTEMPTS ?? 5), 50));
  const lockoutSeconds = Math.max(5, Math.min(Number(env.INTERNAL_AUTH_LOCKOUT_SECONDS ?? 300), 86_400));
  const minResponseMs = Math.max(0, Math.min(Number(env.INTERNAL_AUTH_MIN_RESPONSE_MS ?? 250), 10_000));
  const rateLimitWindowSeconds = Math.max(
    10,
    Math.min(Number(env.INTERNAL_AUTH_RATE_LIMIT_WINDOW_SECONDS ?? 60), 3_600),
  );
  const rateLimitMaxRequests = Math.max(
    1,
    Math.min(Number(env.INTERNAL_AUTH_RATE_LIMIT_MAX_REQUESTS ?? 20), 10_000),
  );
  const rateLimitBlockSeconds = Math.max(
    10,
    Math.min(Number(env.INTERNAL_AUTH_RATE_LIMIT_BLOCK_SECONDS ?? 300), 86_400),
  );
  const requirePrivateNetwork = Boolean(env.INTERNAL_AUTH_REQUIRE_PRIVATE_NETWORK);

  if (!username) {
    throw new InternalAuthError(503, "auth_unconfigured", "INTERNAL_AUTH_USERNAME is not configured");
  }
  if (!jwtSecret || jwtSecret.length < 32) {
    throw new InternalAuthError(
      503,
      "auth_unconfigured",
      "INTERNAL_AUTH_JWT_SECRET is missing or too short (minimum 32 chars)",
    );
  }
  return {
    username,
    password: password || null,
    passwordHash: passwordHash || null,
    jwtSecret,
    tokenTtlSeconds,
    maxFailedAttempts,
    lockoutSeconds,
    minResponseMs,
    rateLimitWindowSeconds,
    rateLimitMaxRequests,
    rateLimitBlockSeconds,
    requirePrivateNetwork,
    issuer,
    audience,
  };
}

function toTokenSessionPolicy(config: InternalAuthConfig): InternalAuthTokenSessionPolicy {
  return {
    tokenTtlSeconds: config.tokenTtlSeconds,
    maxFailedAttempts: config.maxFailedAttempts,
    lockoutSeconds: config.lockoutSeconds,
    minResponseMs: config.minResponseMs,
    rateLimitWindowSeconds: config.rateLimitWindowSeconds,
    rateLimitMaxRequests: config.rateLimitMaxRequests,
    rateLimitBlockSeconds: config.rateLimitBlockSeconds,
    requirePrivateNetwork: config.requirePrivateNetwork,
    issuer: config.issuer,
    audience: config.audience,
    jwtAlgorithm: "HS256",
    singleActiveSessionPerUser: true,
    revokePreviousTokenOnAuthenticate: true,
    revokeTokenOnLogout: true,
    validateTokenHashAgainstStore: true,
  };
}

export function tokenSessionPolicy(): InternalAuthTokenSessionPolicy {
  return toTokenSessionPolicy(loadConfig());
}

function verifyPasswordAgainstConfig(password: string, config: InternalAuthConfig): boolean {
  if (config.passwordHash) {
    const parts = config.passwordHash.split("$");
    if (parts.length === 3 && parts[0] === "scrypt") {
      const salt = Buffer.from(parts[1], "base64");
      const expected = Buffer.from(parts[2], "base64");
      const derived = scryptSync(password, salt, expected.length);
      return safeEqualBuffer(derived, expected);
    }
    if (parts.length === 3 && parts[0] === "sha256") {
      const salt = parts[1];
      const expectedHex = parts[2].toLowerCase();
      const digest = createHash("sha256").update(`${salt}:${password}`).digest("hex").toLowerCase();
      return safeEqualString(digest, expectedHex);
    }
    throw new InternalAuthError(
      503,
      "auth_unconfigured",
      "Unsupported INTERNAL_AUTH_PASSWORD_HASH format. Use scrypt$<salt_b64>$<hash_b64>.",
    );
  }

  return safeEqualString(password, String(config.password || ""));
}

function signJwt(payload: JwtPayload, secret: string): string {
  const header: JwtHeader = { alg: "HS256", typ: "JWT" };
  const headerPart = b64urlEncode(JSON.stringify(header));
  const payloadPart = b64urlEncode(JSON.stringify(payload));
  const signingInput = `${headerPart}.${payloadPart}`;
  const signature = createHmac("sha256", secret).update(signingInput).digest("base64url");
  return `${signingInput}.${signature}`;
}

function verifyJwt(token: string, config: InternalAuthConfig): JwtPayload {
  const parts = token.split(".");
  if (parts.length !== 3) {
    throw new InternalAuthError(401, "token_invalid", "JWT must have three segments");
  }

  const [headerPart, payloadPart, signaturePart] = parts;
  const signingInput = `${headerPart}.${payloadPart}`;
  const expectedSig = createHmac("sha256", config.jwtSecret).update(signingInput).digest("base64url");
  const actualSig = Buffer.from(signaturePart, "base64url");
  const expectedSigBuf = Buffer.from(expectedSig, "base64url");
  if (!safeEqualBuffer(actualSig, expectedSigBuf)) {
    throw new InternalAuthError(401, "token_invalid", "JWT signature verification failed");
  }

  const header = parseJsonObject(b64urlDecode(headerPart), "header");
  if (header.alg !== "HS256" || header.typ !== "JWT") {
    throw new InternalAuthError(401, "token_invalid", "JWT header algorithm/type mismatch");
  }

  const payloadObj = parseJsonObject(b64urlDecode(payloadPart), "payload");
  const payload: JwtPayload = {
    sub: safeString(payloadObj.sub),
    jti: safeString(payloadObj.jti),
    iss: safeString(payloadObj.iss),
    aud: safeString(payloadObj.aud),
    iat: Number(payloadObj.iat || 0),
    exp: Number(payloadObj.exp || 0),
  };

  if (!payload.sub || !payload.jti || !payload.iss || !payload.aud) {
    throw new InternalAuthError(401, "token_invalid", "JWT payload required claims are missing");
  }
  if (!Number.isFinite(payload.iat) || !Number.isFinite(payload.exp)) {
    throw new InternalAuthError(401, "token_invalid", "JWT iat/exp must be numeric");
  }

  const now = currentUnix();
  if (payload.iss !== config.issuer || payload.aud !== config.audience) {
    throw new InternalAuthError(401, "token_invalid", "JWT issuer/audience mismatch");
  }
  if (payload.iat > now + 60) {
    throw new InternalAuthError(401, "token_invalid", "JWT issued-at is in the future");
  }
  if (payload.exp <= now) {
    throw new InternalAuthError(401, "token_expired", "JWT is expired");
  }

  return payload;
}

function parseBearerToken(request: Request): string {
  const authHeader = String(request.headers.authorization ?? "");
  if (!authHeader.toLowerCase().startsWith("bearer ")) {
    throw new InternalAuthError(401, "auth_required", "Authorization: Bearer token is required");
  }
  const token = authHeader.slice("bearer ".length).trim();
  if (!token) {
    throw new InternalAuthError(401, "auth_required", "Bearer token is empty");
  }
  return token;
}

async function issueAuthenticatedSession(
  config: InternalAuthConfig,
  metadata: RequestMetadata,
  authenticationMethod: "password" | "passkey",
): Promise<InternalAuthAuthenticateResult> {
  const now = new Date();
  const iat = currentUnix();
  const exp = iat + config.tokenTtlSeconds;
  const payload: JwtPayload = {
    sub: config.username,
    jti: randomUUID(),
    iss: config.issuer,
    aud: config.audience,
    iat,
    exp,
  };
  const token = signJwt(payload, config.jwtSecret);

  await InternalAuthTokenModel.updateMany({
      username: config.username,
      tokenActive: true,
      $or: [{ expiresAt: { $lte: now } }, { revokedAt: { $ne: null } }],
    }, { $set: {
      tokenActive: false,
      revokedAt: now,
      revokedReason: "expired_or_revoked_cleanup",
    } },
  );

  await InternalAuthTokenModel.updateMany({ username: config.username, tokenActive: true }, { $set: {
      tokenActive: false,
      revokedAt: now,
      revokedReason: "replaced_on_authenticate",
    } },
  );

  await InternalAuthTokenModel.create({
      username: config.username,
      jti: payload.jti,
      tokenHash: tokenHash(token),
      tokenActive: true,
      issuedAt: new Date(iat * 1000),
      expiresAt: new Date(exp * 1000),
    });

  logger.info(
    {
      username: config.username,
      authenticationMethod,
      jti: payload.jti,
      expiresAt: new Date(exp * 1000).toISOString(),
      clientIp: metadata.clientIp,
      requestId: metadata.requestId,
      userAgent: metadata.userAgent,
    },
    "internal_auth_authenticated",
  );

  return {
    token,
    tokenType: "Bearer",
    expiresInSeconds: config.tokenTtlSeconds,
    issuedAt: new Date(iat * 1000).toISOString(),
    expiresAt: new Date(exp * 1000).toISOString(),
  };
}

export function isPrivateOrLoopbackRequest(request: Request): boolean {
  const metadata = extractRequestMetadata(request);
  return metadata.clientIp !== "unknown" && isPrivateOrLoopbackIp(metadata.clientIp);
}

export async function authenticatePasskeySubject(
  username: string,
  request: Request,
): Promise<InternalAuthAuthenticateResult> {
  const config = loadConfig();
  const metadata = extractRequestMetadata(request);
  try {
    enforceNetworkPolicy(config, metadata);
    enforceRequestRateLimit(config, metadata);
    if (!safeEqualString(safeString(username), config.username)) {
      throw new InternalAuthError(403, "passkey_subject_invalid", "Passkey subject does not match internal operator");
    }
    return await issueAuthenticatedSession(config, metadata, "passkey");
  } catch (error) {
    logger.error(
      {
        authenticationMethod: "passkey",
        code: error instanceof InternalAuthError ? error.code : "session_issue_failed",
        error: redactSensitive(String(error instanceof Error ? error.message : error)),
        username: safeString(username) || null,
        clientIp: metadata.clientIp,
        requestId: metadata.requestId,
      },
      "internal_auth_passkey_rejected",
    );
    throw error;
  }
}

export async function authenticate(
  username: string,
  password: string,
  request?: Request,
): Promise<InternalAuthAuthenticateResult> {
  const startedAtMs = Date.now();
  const config = loadConfig();
  const metadata = extractRequestMetadata(request);
  try {
    enforceNetworkPolicy(config, metadata);
    enforceRequestRateLimit(config, metadata);

    const remainingLockMs = lockRemainingMs(config);
    if (remainingLockMs > 0) {
      logger.warn(
        {
          username: config.username,
          retryAfterSeconds: Math.ceil(remainingLockMs / 1000),
          clientIp: metadata.clientIp,
          requestId: metadata.requestId,
        },
        "internal_auth_locked",
      );
      throw new InternalAuthError(
        429,
        "auth_locked",
        `Authentication temporarily locked. Retry in ${Math.ceil(remainingLockMs / 1000)}s`,
      );
    }

    const normalizedUser = safeString(username);
    const normalizedPass = String(password ?? "");
    if (!normalizedUser || !normalizedPass) {
      throw new InternalAuthError(400, "auth_bad_request", "username and password are required");
    }
    if (!config.password && !config.passwordHash) {
      throw new InternalAuthError(
        503,
        "auth_unconfigured",
        "Set INTERNAL_AUTH_PASSWORD or INTERNAL_AUTH_PASSWORD_HASH",
      );
    }

    // Validate password hash regardless of username match to reduce user-enumeration timing signal.
    const passwordValid = verifyPasswordAgainstConfig(normalizedPass, config);
    const userValid = safeEqualString(normalizedUser, config.username);
    if (!userValid || !passwordValid) {
      registerFailedAttempt(config, metadata);
      throw new InternalAuthError(401, "auth_invalid_credentials", "Invalid credentials");
    }
    resetFailedAttempts(config);

    return await issueAuthenticatedSession(config, metadata, "password");
  } catch (error) {
    if (error instanceof InternalAuthError) {
      const logPayload = {
        code: error.code,
        statusCode: error.statusCode,
        username: safeString(username) || null,
        clientIp: metadata.clientIp,
        requestId: metadata.requestId,
      };
      if (error.statusCode >= 500) {
        logger.error(logPayload, "internal_auth_rejected");
      } else {
        logger.warn(logPayload, "internal_auth_rejected");
      }
    } else {
      logger.error(
        {
          error: redactSensitive(String(error instanceof Error ? error.message : error)),
          username: safeString(username) || null,
          clientIp: metadata.clientIp,
          requestId: metadata.requestId,
        },
        "internal_auth_unhandled_error",
      );
    }
    throw error;
  } finally {
    await enforceMinAuthResponse(startedAtMs, config.minResponseMs);
  }
}

async function authorizeToken(token: string, requestMetadata: RequestMetadata): Promise<InternalAuthContext> {
  const config = loadConfig();
  enforceNetworkPolicy(config, requestMetadata);
  const payload = verifyJwt(token, config);
  const now = new Date();
  const record = await InternalAuthTokenModel.findOne({ jti: payload.jti }).lean() as Record<string, any> | null;

  if (!record || !record.tokenActive) {
    throw new InternalAuthError(401, "token_inactive", "Token is not active");
  }
  if (record.username !== payload.sub) {
    throw new InternalAuthError(401, "token_invalid", "Token subject mismatch");
  }
  if (record.expiresAt.getTime() <= now.getTime()) {
    await InternalAuthTokenModel.updateOne({ _id: record._id, tokenActive: true }, { $set: {
        tokenActive: false,
        revokedAt: now,
        revokedReason: "expired",
        lastUsedAt: now,
      } },
    );
    throw new InternalAuthError(401, "token_expired", "Token is expired");
  }
  if (!safeEqualString(record.tokenHash, tokenHash(token))) {
    throw new InternalAuthError(401, "token_invalid", "Token hash mismatch");
  }

  await InternalAuthTokenModel.updateOne({ _id: record._id, tokenActive: true }, { $set: { lastUsedAt: now } });

  logger.debug(
    {
      username: record.username,
      jti: record.jti,
      expiresAt: record.expiresAt.toISOString(),
      clientIp: requestMetadata.clientIp,
      requestId: requestMetadata.requestId,
    },
    "internal_auth_authorized",
  );

  return {
    username: record.username,
    jti: record.jti,
    issuedAt: record.issuedAt.toISOString(),
    expiresAt: record.expiresAt.toISOString(),
  };
}

export async function authorizeBearerToken(
  tokenRaw: string,
  metadata: RequestMetadata = {
    clientIp: "127.0.0.1",
    requestId: randomUUID(),
    userAgent: "daily-ev-pipeline-operations-mcp",
  },
): Promise<InternalAuthContext> {
  const token = safeString(tokenRaw);
  if (!token) throw new InternalAuthError(401, "auth_required", "Bearer token is empty");
  return authorizeToken(token, metadata);
}

export async function authorizeRequest(request: Request, metadata?: RequestMetadata): Promise<InternalAuthContext> {
  return authorizeToken(parseBearerToken(request), metadata || extractRequestMetadata(request));
}

export async function logout(request: Request): Promise<InternalAuthContext> {
  const metadata = extractRequestMetadata(request);
  const context = await authorizeRequest(request, metadata);
  const now = new Date();
  await InternalAuthTokenModel.updateOne({ jti: context.jti, tokenActive: true }, { $set: {
      tokenActive: false,
      revokedAt: now,
      revokedReason: "logout",
      lastUsedAt: now,
    } },
  );
  logger.info(
    {
      username: context.username,
      jti: context.jti,
      clientIp: metadata.clientIp,
      requestId: metadata.requestId,
    },
    "internal_auth_logout",
  );
  return context;
}

export function buildPasswordHash(password: string): string {
  const safePassword = String(password ?? "");
  if (!safePassword) {
    throw new Error("Password is required");
  }
  const salt = randomBytes(16);
  const hash = scryptSync(safePassword, salt, 64);
  return `scrypt$${salt.toString("base64")}$${hash.toString("base64")}`;
}
