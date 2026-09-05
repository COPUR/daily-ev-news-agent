export type InternalAuthTokenRecord = {
  username: string;
  jti: string;
  issuedAt: Date;
  expiresAt: Date;
};

export type NewInternalAuthToken = InternalAuthTokenRecord & {
  tokenHash: string;
};

export type InternalAuthTokenMatch = {
  jti: string;
  username: string;
  tokenHash: string;
  now: Date;
};

export type InternalAuthTokenMatchResult =
  | { kind: "matched"; token: InternalAuthTokenRecord }
  | {
      kind: "miss";
      reason: "inactive" | "subject_mismatch" | "hash_mismatch" | "expired";
    };

/**
 * Application-facing persistence boundary for the internal operator session
 * ledger. Implementations must make replacement atomic and must never return a
 * matched token from a read followed by a separate touch write.
 */
export interface InternalAuthTokenRepositoryPort {
  replaceActiveToken(token: NewInternalAuthToken, replacedAt: Date): Promise<void>;
  matchActiveTokenAndTouch(input: InternalAuthTokenMatch): Promise<InternalAuthTokenMatchResult>;
  revokeActiveToken(input: {
    jti: string;
    username: string;
    revokedAt: Date;
    reason: "logout";
  }): Promise<boolean>;
}

export const INTERNAL_AUTH_SOURCE_BUCKET_COUNT = 64;

export type InternalAuthAttemptScope = {
  id: string;
  kind: "account" | "account_source";
  accountKey: string;
  sourceKey: string;
  sourceBucket: number | null;
};

export type InternalAuthAttemptScopes = {
  account: InternalAuthAttemptScope;
  accountSource: InternalAuthAttemptScope;
};

export type InternalAuthAttemptDimensionResult = {
  rateLimited: boolean;
  rateRetryAfterMs: number;
  lockRemainingMs: number;
};

export type InternalAuthRequestGuardResult = InternalAuthAttemptDimensionResult & {
  account: InternalAuthAttemptDimensionResult;
  accountSource: InternalAuthAttemptDimensionResult;
  rateLimitedBy: "account" | "account_source" | null;
  lockedBy: "account" | "account_source" | null;
};

export type InternalAuthFailureDimensionResult = {
  failedAttempts: number;
  lockApplied: boolean;
  lockRemainingMs: number;
};

export type InternalAuthFailureResult = InternalAuthFailureDimensionResult & {
  account: InternalAuthFailureDimensionResult;
  accountSource: InternalAuthFailureDimensionResult;
  lockAppliedBy: "account" | "account_source" | null;
};

export type InternalAuthRequestGuardInput = {
  scopes: InternalAuthAttemptScopes;
  now: Date;
  windowMs: number;
  maxRequests: number;
  blockMs: number;
  expiresAt: Date;
};

export type InternalAuthFailureInput = {
  scopes: InternalAuthAttemptScopes;
  now: Date;
  maxFailedAttempts: number;
  lockoutMs: number;
  expiresAt: Date;
};

export type InternalAuthClearSourceFailuresInput = {
  scope: InternalAuthAttemptScope;
  expiresAt: Date;
};

/**
 * Shared persistence boundary for password-attempt and request-rate state.
 * Implementations must independently update the account-wide and bounded
 * account+source scopes atomically and expire inactive state. A successful
 * password authentication may clear only its account+source failure scope;
 * the global account failure budget must remain intact. Process-local maps are
 * not a conforming implementation.
 */
export interface InternalAuthAttemptRepositoryPort {
  consumeRequest(input: InternalAuthRequestGuardInput): Promise<InternalAuthRequestGuardResult>;
  registerFailure(input: InternalAuthFailureInput): Promise<InternalAuthFailureResult>;
  clearSourceFailures(input: InternalAuthClearSourceFailuresInput): Promise<void>;
}
