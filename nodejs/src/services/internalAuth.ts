import { createHash, createHmac, randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import net from "node:net";
import type { Request } from "express";
import { env } from "../config/env.js";
import { canonicalizeClientIp } from "../security/clientIp.js";
import { redactSensitive } from "../utils/redact.js";
import { logger } from "../utils/logger.js";
import { INTERNAL_AUTH_SOURCE_BUCKET_COUNT } from "./internalAuth/ports.js";
import type {
  InternalAuthAttemptRepositoryPort,
  InternalAuthAttemptScopes,
  InternalAuthTokenRepositoryPort,
} from "./internalAuth/ports.js";

type JwtHeader = {
  alg: "HS256";
  typ: "JWT";
};

export type InternalAuthRole = "owner" | "operator";

type JwtPayload = {
  sub: string;
  role?: InternalAuthRole;
  amr?: "password" | "passkey";
  jti: string;
  iss: string;
  aud: string;
  iat: number;
  exp: number;
};

type InternalAuthCredentialAccount = {
  username: string;
  password: string | null;
  passwordHash: string | null;
};

type InternalAuthConfig = {
  username: string;
  password: string | null;
  passwordHash: string | null;
  testOperator: InternalAuthCredentialAccount | null;
  testOwner: InternalAuthCredentialAccount | null;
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
  role: InternalAuthRole;
  authenticationMethod?: "password" | "passkey";
  jti: string;
  issuedAt: string;
  expiresAt: string;
};

export type InternalAuthAuthenticateResult = {
  token: string;
  tokenType: "Bearer";
  role: InternalAuthRole;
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

function isPrivateOrLoopbackIp(rawIp: string): boolean {
  const ip = canonicalizeClientIp(rawIp);
  if (ip === "unknown") return false;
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
  const requestIp = headerValue((request as any)?.ip);
  const socketIp = headerValue((request as any)?.socket?.remoteAddress || (request as any)?.connection?.remoteAddress);
  // Express derives request.ip from X-Forwarded-For only when the immediate
  // peer matches the server's explicit trust-proxy policy. Reading the header
  // directly here would let any caller spoof a private address.
  const trustedRequestIp = canonicalizeClientIp(requestIp);
  const clientIp = trustedRequestIp !== "unknown" ? trustedRequestIp : canonicalizeClientIp(socketIp);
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

export type RequestMetadata = {
  clientIp: string;
  requestId: string;
  userAgent: string;
};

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

function opaqueStateKey(namespace: string, value: string, secret: string): string {
  return createHmac("sha256", secret).update(`${namespace}\0${value}`).digest("hex");
}

function attemptScopes(
  config: InternalAuthConfig,
  metadata: RequestMetadata,
  targetUsername?: string,
): InternalAuthAttemptScopes {
  const effectiveUsername = safeString(targetUsername || config.username).toLowerCase();
  const accountKey = opaqueStateKey(
    "internal-auth-account-v2",
    effectiveUsername,
    config.jwtSecret,
  );
  const rawSourceKey = opaqueStateKey(
    "internal-auth-source-v2",
    canonicalizeClientIp(metadata.clientIp),
    config.jwtSecret,
  );
  const sourceBucket = Number.parseInt(rawSourceKey.slice(0, 8), 16) % INTERNAL_AUTH_SOURCE_BUCKET_COUNT;
  const sourceKey = opaqueStateKey("internal-auth-source-bucket-v2", String(sourceBucket), config.jwtSecret);
  return {
    account: {
      id: opaqueStateKey("internal-auth-account-state-v2", accountKey, config.jwtSecret),
      kind: "account",
      accountKey,
      sourceKey: opaqueStateKey("internal-auth-account-global-v2", accountKey, config.jwtSecret),
      sourceBucket: null,
    },
    accountSource: {
      id: opaqueStateKey("internal-auth-account-source-state-v2", `${accountKey}\0${sourceBucket}`, config.jwtSecret),
      kind: "account_source",
      accountKey,
      sourceKey,
      sourceBucket,
    },
  };
}

function attemptStateExpiresAt(config: InternalAuthConfig, now: Date): Date {
  const retentionMs = Math.max(
    config.lockoutSeconds * 1000,
    (config.rateLimitWindowSeconds + config.rateLimitBlockSeconds) * 1000,
    60_000,
  );
  return new Date(now.getTime() + retentionMs + 60_000);
}

async function registerFailedAttempt(
  repository: InternalAuthAttemptRepositoryPort,
  config: InternalAuthConfig,
  metadata: RequestMetadata,
  scopes: InternalAuthAttemptScopes,
) {
  const now = new Date(Date.now());
  const outcome = await repository.registerFailure({
    scopes,
    now,
    maxFailedAttempts: config.maxFailedAttempts,
    lockoutMs: config.lockoutSeconds * 1000,
    expiresAt: attemptStateExpiresAt(config, now),
  });
  logger.warn(
    {
      username: config.username,
      failedAttempts: outcome.failedAttempts,
      lockApplied: outcome.lockApplied,
      lockAppliedBy: outcome.lockAppliedBy,
      accountFailedAttempts: outcome.account.failedAttempts,
      accountSourceFailedAttempts: outcome.accountSource.failedAttempts,
      lockoutSeconds: outcome.lockApplied ? config.lockoutSeconds : 0,
      clientIp: metadata.clientIp,
      requestId: metadata.requestId,
    },
    "internal_auth_failed_attempt",
  );
}

function enforceNetworkPolicy(config: InternalAuthConfig, metadata: RequestMetadata) {
  if (!config.requirePrivateNetwork) return;
  if (metadata.clientIp === "unknown") {
    logger.warn({ requestId: metadata.requestId }, "internal_auth_network_unknown");
    throw new InternalAuthError(403, "auth_forbidden_network", "Client IP could not be verified");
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

async function enforceRequestRateLimit(
  repository: InternalAuthAttemptRepositoryPort,
  config: InternalAuthConfig,
  metadata: RequestMetadata,
  targetUsername?: string,
): Promise<{ scopes: InternalAuthAttemptScopes; lockRemainingMs: number; lockedBy: "account" | "account_source" | null }> {
  const now = new Date(Date.now());
  const scopes = attemptScopes(config, metadata, targetUsername);
  const outcome = await repository.consumeRequest({
    scopes,
    now,
    windowMs: config.rateLimitWindowSeconds * 1000,
    maxRequests: config.rateLimitMaxRequests,
    blockMs: config.rateLimitBlockSeconds * 1000,
    expiresAt: attemptStateExpiresAt(config, now),
  });
  if (outcome.rateLimited) {
    const retryAfterSeconds = Math.max(1, Math.ceil(outcome.rateRetryAfterMs / 1000));
    logger.warn(
      {
        clientIp: metadata.clientIp,
        requestId: metadata.requestId,
        retryAfterSeconds,
        rateLimitedBy: outcome.rateLimitedBy,
      },
      "internal_auth_rate_limited",
    );
    throw new InternalAuthError(
      429,
      "auth_rate_limited",
      `Authentication rate limit exceeded. Retry in ${retryAfterSeconds}s`,
    );
  }
  return { scopes, lockRemainingMs: outcome.lockRemainingMs, lockedBy: outcome.lockedBy };
}

function loadConfig(): InternalAuthConfig {
  const username = safeString(env.INTERNAL_AUTH_USERNAME);
  const password = safeString(env.INTERNAL_AUTH_PASSWORD);
  const passwordHash = safeString(env.INTERNAL_AUTH_PASSWORD_HASH);
  const testUsername = env.NODE_ENV !== "production" ? safeString((env as any).INTERNAL_AUTH_TEST_USERNAME) : "";
  const testPassword = env.NODE_ENV !== "production" ? safeString((env as any).INTERNAL_AUTH_TEST_PASSWORD) : "";
  const testPasswordHash = env.NODE_ENV !== "production" ? safeString((env as any).INTERNAL_AUTH_TEST_PASSWORD_HASH) : "";
  const testOwnerUsername = env.NODE_ENV !== "production" ? safeString((env as any).INTERNAL_AUTH_TEST_OWNER_USERNAME) : "";
  const testOwnerPassword = env.NODE_ENV !== "production" ? safeString((env as any).INTERNAL_AUTH_TEST_OWNER_PASSWORD) : "";
  const testOwnerPasswordHash = env.NODE_ENV !== "production" ? safeString((env as any).INTERNAL_AUTH_TEST_OWNER_PASSWORD_HASH) : "";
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
  const testOperator: InternalAuthCredentialAccount | null = (
    testUsername
    && testUsername.toLowerCase() !== username.toLowerCase()
    && (testPassword || testPasswordHash)
  )
    ? {
        username: testUsername,
        password: testPassword || null,
        passwordHash: testPasswordHash || null,
      }
    : null;
  const testOwner: InternalAuthCredentialAccount | null = (
    testOwnerUsername
    && testOwnerUsername.toLowerCase() !== username.toLowerCase()
    && testOwnerUsername.toLowerCase() !== testUsername.toLowerCase()
    && (testOwnerPassword || testOwnerPasswordHash)
  )
    ? {
        username: testOwnerUsername,
        password: testOwnerPassword || null,
        passwordHash: testOwnerPasswordHash || null,
      }
    : null;

  return {
    username,
    password: password || null,
    passwordHash: passwordHash || null,
    testOperator,
    testOwner,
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

function verifyPasswordAgainstAccount(password: string, account: InternalAuthCredentialAccount): boolean {
  if (account.passwordHash) {
    const parts = account.passwordHash.split("$");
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

  return safeEqualString(password, String(account.password || ""));
}

function signJwt(payload: JwtPayload, secret: string): string {
  const header: JwtHeader = { alg: "HS256", typ: "JWT" };
  const headerPart = b64urlEncode(JSON.stringify(header));
  const payloadPart = b64urlEncode(JSON.stringify(payload));
  const signingInput = `${headerPart}.${payloadPart}`;
  const signature = createHmac("sha256", secret).update(signingInput).digest("base64url");
  return `${signingInput}.${signature}`;
}

function resolveSubjectRole(subjectUsername: string, config: InternalAuthConfig): InternalAuthRole {
  if (
    config.testOperator
    && safeEqualString(subjectUsername.toLowerCase(), config.testOperator.username.toLowerCase())
  ) {
    return "operator";
  }
  return "owner";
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
  const sub = safeString(payloadObj.sub);
  const rawRole = safeString(payloadObj.role);
  const rawAmr = safeString(payloadObj.amr);
  const payload: JwtPayload = {
    sub,
    role: rawRole === "operator" || rawRole === "owner" ? rawRole : resolveSubjectRole(sub, config),
    ...(rawAmr === "password" || rawAmr === "passkey" ? { amr: rawAmr } : {}),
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

function parseBearerValue(rawHeader: unknown, headerName: string): string {
  const authHeader = String(rawHeader ?? "");
  if (!authHeader.toLowerCase().startsWith("bearer ")) {
    throw new InternalAuthError(
      401,
      "auth_required",
      headerName === "Authorization"
        ? "Sign in with passkey or provide an Authorization: Bearer token"
        : `${headerName}: Bearer token is required`,
    );
  }
  const token = authHeader.slice("bearer ".length).trim();
  if (!token) {
    throw new InternalAuthError(401, "auth_required", "Bearer token is empty");
  }
  return token;
}

export function parseInternalBearerToken(request: Request): string {
  const dedicatedHeader = request.headers["x-internal-authorization"];
  if (headerValue(dedicatedHeader)) {
    return parseBearerValue(dedicatedHeader, "X-Internal-Authorization");
  }
  if (env.OAUTH2_DPOP_ENABLED) {
    // Authorization belongs exclusively to the OAuth DPoP boundary in this
    // mode. Never reinterpret its access token as an internal operator token.
    throw new InternalAuthError(
      401,
      "auth_required",
      "X-Internal-Authorization: Bearer token is required",
    );
  }
  return parseBearerValue(request.headers.authorization, "Authorization");
}

async function issueAuthenticatedSession(
  repository: InternalAuthTokenRepositoryPort,
  config: InternalAuthConfig,
  metadata: RequestMetadata,
  authenticationMethod: "password" | "passkey",
  subjectUsername: string = config.username,
  subjectRole?: InternalAuthRole,
): Promise<InternalAuthAuthenticateResult> {
  const role: InternalAuthRole = subjectRole ?? resolveSubjectRole(subjectUsername, config);
  const now = new Date();
  const iat = currentUnix();
  const exp = iat + config.tokenTtlSeconds;
  const payload: JwtPayload = {
    sub: subjectUsername,
    role,
    amr: authenticationMethod,
    jti: randomUUID(),
    iss: config.issuer,
    aud: config.audience,
    iat,
    exp,
  };
  const token = signJwt(payload, config.jwtSecret);

  await repository.replaceActiveToken({
    username: subjectUsername,
    jti: payload.jti,
    tokenHash: tokenHash(token),
    issuedAt: new Date(iat * 1000),
    expiresAt: new Date(exp * 1000),
  }, now);

  logger.info(
    {
      username: subjectUsername,
      role,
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
    role,
    expiresInSeconds: config.tokenTtlSeconds,
    issuedAt: new Date(iat * 1000).toISOString(),
    expiresAt: new Date(exp * 1000).toISOString(),
  };
}

export function isPrivateOrLoopbackRequest(request: Request): boolean {
  const metadata = extractRequestMetadata(request);
  return metadata.clientIp !== "unknown" && isPrivateOrLoopbackIp(metadata.clientIp);
}

async function authenticatePasskeySubjectWithRepository(
  repository: InternalAuthTokenRepositoryPort,
  attemptRepository: InternalAuthAttemptRepositoryPort,
  username: string,
  request: Request,
): Promise<InternalAuthAuthenticateResult> {
  const config = loadConfig();
  const metadata = extractRequestMetadata(request);
  try {
    enforceNetworkPolicy(config, metadata);
    await enforceRequestRateLimit(attemptRepository, config, metadata);
    if (!safeEqualString(safeString(username), config.username)) {
      throw new InternalAuthError(403, "passkey_subject_invalid", "Passkey subject does not match internal operator");
    }
    return await issueAuthenticatedSession(repository, config, metadata, "passkey");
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

async function authenticateWithRepository(
  repository: InternalAuthTokenRepositoryPort,
  attemptRepository: InternalAuthAttemptRepositoryPort,
  username: string,
  password: string,
  request?: Request,
): Promise<InternalAuthAuthenticateResult> {
  const startedAtMs = Date.now();
  const config = loadConfig();
  const metadata = extractRequestMetadata(request);
  try {
    enforceNetworkPolicy(config, metadata);
    const normalizedUser = safeString(username);
    const isTestOperator = Boolean(
      config.testOperator && normalizedUser && safeEqualString(normalizedUser, config.testOperator.username),
    );
    const isTestOwner = Boolean(
      config.testOwner && normalizedUser && safeEqualString(normalizedUser, config.testOwner.username),
    );
    const targetAccount: InternalAuthCredentialAccount = isTestOperator
      ? config.testOperator!
      : isTestOwner
        ? config.testOwner!
        : { username: config.username, password: config.password, passwordHash: config.passwordHash };
    const targetRole: InternalAuthRole = isTestOperator ? "operator" : "owner";

    const guard = await enforceRequestRateLimit(attemptRepository, config, metadata, targetAccount.username);

    const remainingLockMs = guard.lockRemainingMs;
    if (remainingLockMs > 0) {
      logger.warn(
        {
          username: targetAccount.username,
          retryAfterSeconds: Math.ceil(remainingLockMs / 1000),
          lockedBy: guard.lockedBy,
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

    const normalizedPass = String(password ?? "");
    if (!normalizedUser || !normalizedPass) {
      throw new InternalAuthError(400, "auth_bad_request", "username and password are required");
    }
    if (!targetAccount.password && !targetAccount.passwordHash) {
      throw new InternalAuthError(
        503,
        "auth_unconfigured",
        "Set INTERNAL_AUTH_PASSWORD or INTERNAL_AUTH_PASSWORD_HASH",
      );
    }

    // Validate password hash regardless of username match to reduce user-enumeration timing signal.
    const passwordValid = verifyPasswordAgainstAccount(normalizedPass, targetAccount);
    const userValid = safeEqualString(normalizedUser, targetAccount.username);
    if (!userValid || !passwordValid) {
      await registerFailedAttempt(attemptRepository, config, metadata, guard.scopes);
      throw new InternalAuthError(401, "auth_invalid_credentials", "Invalid credentials");
    }
    await attemptRepository.clearSourceFailures({
      scope: guard.scopes.accountSource,
      expiresAt: attemptStateExpiresAt(config, new Date(Date.now())),
    });

    return await issueAuthenticatedSession(repository, config, metadata, "password", targetAccount.username, targetRole);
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

async function authorizeToken(
  repository: InternalAuthTokenRepositoryPort,
  token: string,
  requestMetadata: RequestMetadata,
): Promise<InternalAuthContext> {
  const config = loadConfig();
  enforceNetworkPolicy(config, requestMetadata);
  const payload = verifyJwt(token, config);
  const now = new Date();
  const matched = await repository.matchActiveTokenAndTouch({
    jti: payload.jti,
    username: payload.sub,
    tokenHash: tokenHash(token),
    now,
  });
  if (matched.kind === "miss") {
    if (matched.reason === "expired") {
      throw new InternalAuthError(401, "token_expired", "Token is expired");
    }
    if (matched.reason === "subject_mismatch") {
      throw new InternalAuthError(401, "token_invalid", "Token subject mismatch");
    }
    if (matched.reason === "hash_mismatch") {
      throw new InternalAuthError(401, "token_invalid", "Token hash mismatch");
    }
    throw new InternalAuthError(401, "token_inactive", "Token is not active");
  }
  const record = matched.token;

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
    role: payload.role ?? resolveSubjectRole(record.username, config),
    ...(payload.amr ? { authenticationMethod: payload.amr } : {}),
    jti: record.jti,
    issuedAt: record.issuedAt.toISOString(),
    expiresAt: record.expiresAt.toISOString(),
  };
}

export class InternalAuthApplicationService {
  constructor(
    private readonly repository: InternalAuthTokenRepositoryPort,
    private readonly attemptRepository: InternalAuthAttemptRepositoryPort,
  ) {}

  authenticatePasskeySubject(username: string, request: Request): Promise<InternalAuthAuthenticateResult> {
    return authenticatePasskeySubjectWithRepository(this.repository, this.attemptRepository, username, request);
  }

  authenticate(username: string, password: string, request?: Request): Promise<InternalAuthAuthenticateResult> {
    return authenticateWithRepository(this.repository, this.attemptRepository, username, password, request);
  }

  async authorizeBearerToken(
    tokenRaw: string,
    metadata: RequestMetadata = {
      clientIp: "127.0.0.1",
      requestId: randomUUID(),
      userAgent: "daily-ev-pipeline-operations-mcp",
    },
  ): Promise<InternalAuthContext> {
    const token = safeString(tokenRaw);
    if (!token) throw new InternalAuthError(401, "auth_required", "Bearer token is empty");
    return authorizeToken(this.repository, token, metadata);
  }

  async authorizeRequest(request: Request, metadata?: RequestMetadata): Promise<InternalAuthContext> {
    return authorizeToken(
      this.repository,
      parseInternalBearerToken(request),
      metadata || extractRequestMetadata(request),
    );
  }

  async logout(request: Request): Promise<InternalAuthContext> {
    const metadata = extractRequestMetadata(request);
    const context = await this.authorizeRequest(request, metadata);
    const now = new Date();
    await this.repository.revokeActiveToken({
      jti: context.jti,
      username: context.username,
      revokedAt: now,
      reason: "logout",
    });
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

  tokenSessionPolicy(): InternalAuthTokenSessionPolicy {
    return tokenSessionPolicy();
  }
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
