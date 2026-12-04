import { InternalAuthAttemptStateModel } from "./models.js";
import { INTERNAL_AUTH_SOURCE_BUCKET_COUNT } from "../../services/internalAuth/ports.js";
import type {
  InternalAuthAttemptDimensionResult,
  InternalAuthAttemptRepositoryPort,
  InternalAuthAttemptScope,
  InternalAuthAttemptScopes,
  InternalAuthFailureDimensionResult,
  InternalAuthFailureInput,
  InternalAuthFailureResult,
  InternalAuthRequestGuardInput,
  InternalAuthRequestGuardResult,
} from "../../services/internalAuth/ports.js";

function millisecondsUntil(value: unknown, now: Date): number {
  if (value == null) return 0;
  const timestamp = value instanceof Date ? value.getTime() : new Date(String(value)).getTime();
  if (!Number.isFinite(timestamp)) throw new Error("Malformed internal auth attempt timestamp");
  return Math.max(0, timestamp - now.getTime());
}

function numberField(value: unknown, field: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`Malformed internal auth attempt ${field}`);
  }
  return parsed;
}

function isDuplicateKey(error: unknown): boolean {
  return Number((error as { code?: unknown } | null)?.code) === 11000;
}

async function atomicUpsert(
  scope: InternalAuthAttemptScope,
  pipeline: Record<string, unknown>[],
): Promise<Record<string, unknown>> {
  const update = () => InternalAuthAttemptStateModel.findOneAndUpdate(
    { _id: scope.id },
    pipeline,
    { new: true, upsert: true, setDefaultsOnInsert: false, updatePipeline: true },
  ).lean() as Promise<Record<string, unknown> | null>;

  let row: Record<string, unknown> | null;
  try {
    row = await update();
  } catch (error) {
    // Concurrent first requests can race on the deterministic _id. The losing
    // insert performed no update, so retrying once applies exactly one consume.
    if (!isDuplicateKey(error)) throw error;
    row = await update();
  }
  if (!row) throw new Error("Internal auth attempt state update returned no record");
  return row;
}

function assertScopes(scopes: InternalAuthAttemptScopes): void {
  if (
    scopes.account.kind !== "account"
    || scopes.account.sourceBucket !== null
    || scopes.accountSource.kind !== "account_source"
    || !Number.isSafeInteger(scopes.accountSource.sourceBucket)
    || Number(scopes.accountSource.sourceBucket) < 0
    || Number(scopes.accountSource.sourceBucket) >= INTERNAL_AUTH_SOURCE_BUCKET_COUNT
    || scopes.account.accountKey !== scopes.accountSource.accountKey
    || scopes.account.id === scopes.accountSource.id
  ) {
    throw new Error("Malformed internal auth attempt scopes");
  }
}

function scopeFields(scope: InternalAuthAttemptScope, expiresAt: Date) {
  return {
    scopeKind: { $literal: scope.kind },
    accountKey: { $literal: scope.accountKey },
    sourceKey: { $literal: scope.sourceKey },
    sourceBucket: { $literal: scope.sourceBucket },
    expiresAt: { $literal: expiresAt },
  };
}

async function consumeScope(
  scope: InternalAuthAttemptScope,
  input: InternalAuthRequestGuardInput,
): Promise<InternalAuthAttemptDimensionResult> {
  const epoch = new Date(0);
  const blockUntil = new Date(input.now.getTime() + input.blockMs);
  const row = await atomicUpsert(scope, [
    {
      $set: {
        ...scopeFields(scope, input.expiresAt),
        _requestWasBlocked: {
          $gt: [{ $ifNull: ["$rateBlockedUntil", epoch] }, input.now],
        },
        _requestWindowExpired: {
          $gte: [
            { $subtract: [input.now, { $ifNull: ["$rateWindowStartedAt", epoch] }] },
            input.windowMs,
          ],
        },
      },
    },
    {
      $set: {
        rateWindowStartedAt: {
          $cond: ["$_requestWindowExpired", input.now, { $ifNull: ["$rateWindowStartedAt", input.now] }],
        },
        rateRequestCount: {
          $cond: [
            "$_requestWasBlocked",
            { $ifNull: ["$rateRequestCount", 0] },
            {
              $add: [
                { $cond: ["$_requestWindowExpired", 0, { $ifNull: ["$rateRequestCount", 0] }] },
                1,
              ],
            },
          ],
        },
        failedAttempts: { $ifNull: ["$failedAttempts", 0] },
        lastFailedAt: { $ifNull: ["$lastFailedAt", null] },
        lockUntil: { $ifNull: ["$lockUntil", null] },
      },
    },
    {
      $set: {
        rateBlockedUntil: {
          $cond: [
            "$_requestWasBlocked",
            "$rateBlockedUntil",
            { $cond: [{ $gt: ["$rateRequestCount", input.maxRequests] }, blockUntil, null] },
          ],
        },
      },
    },
    { $unset: ["_requestWasBlocked", "_requestWindowExpired"] },
  ]);

  const rateRetryAfterMs = millisecondsUntil(row.rateBlockedUntil, input.now);
  return {
    rateLimited: rateRetryAfterMs > 0,
    rateRetryAfterMs,
    lockRemainingMs: millisecondsUntil(row.lockUntil, input.now),
  };
}

async function registerFailureForScope(
  scope: InternalAuthAttemptScope,
  input: InternalAuthFailureInput,
): Promise<InternalAuthFailureDimensionResult> {
  const epoch = new Date(0);
  const nextLockUntil = new Date(input.now.getTime() + input.lockoutMs);
  const row = await atomicUpsert(scope, [
    {
      $set: {
        ...scopeFields(scope, input.expiresAt),
        rateWindowStartedAt: { $ifNull: ["$rateWindowStartedAt", input.now] },
        rateRequestCount: { $ifNull: ["$rateRequestCount", 0] },
        _failureLockActive: { $gt: [{ $ifNull: ["$lockUntil", epoch] }, input.now] },
        _failureWindowExpired: {
          $gte: [
            { $subtract: [input.now, { $ifNull: ["$lastFailedAt", epoch] }] },
            input.lockoutMs,
          ],
        },
      },
    },
    {
      $set: {
        _nextFailedAttempts: {
          $cond: [
            "$_failureLockActive",
            { $ifNull: ["$failedAttempts", 0] },
            {
              $add: [
                { $cond: ["$_failureWindowExpired", 0, { $ifNull: ["$failedAttempts", 0] }] },
                1,
              ],
            },
          ],
        },
      },
    },
    {
      $set: {
        _failureLocksNow: {
          $and: [
            { $not: ["$_failureLockActive"] },
            { $gte: ["$_nextFailedAttempts", input.maxFailedAttempts] },
          ],
        },
      },
    },
    {
      $set: {
        failedAttempts: {
          $cond: ["$_failureLocksNow", 0, "$_nextFailedAttempts"],
        },
        lastFailedAt: {
          $cond: ["$_failureLockActive", { $ifNull: ["$lastFailedAt", input.now] }, input.now],
        },
        lockUntil: {
          $cond: [
            "$_failureLockActive",
            "$lockUntil",
            { $cond: ["$_failureLocksNow", nextLockUntil, null] },
          ],
        },
      },
    },
    { $unset: ["_failureLockActive", "_failureWindowExpired", "_nextFailedAttempts", "_failureLocksNow"] },
  ]);

  const lockRemainingMs = millisecondsUntil(row.lockUntil, input.now);
  const storedFailures = numberField(row.failedAttempts, "failedAttempts");
  const lockApplied = lockRemainingMs > 0 && storedFailures === 0;
  return {
    failedAttempts: lockApplied ? input.maxFailedAttempts : storedFailures,
    lockApplied,
    lockRemainingMs,
  };
}

export class MongoInternalAuthAttemptRepository implements InternalAuthAttemptRepositoryPort {
  async consumeRequest(input: InternalAuthRequestGuardInput): Promise<InternalAuthRequestGuardResult> {
    assertScopes(input.scopes);
    // Account first: if the second write fails, the global protection remains
    // conservative and the caller fails closed rather than bypassing it.
    const account = await consumeScope(input.scopes.account, input);
    const accountSource = await consumeScope(input.scopes.accountSource, input);
    const rateLimitedBy = account.rateLimited ? "account" : accountSource.rateLimited ? "account_source" : null;
    const lockedBy = account.lockRemainingMs > 0 ? "account" : accountSource.lockRemainingMs > 0 ? "account_source" : null;
    return {
      account,
      accountSource,
      rateLimited: account.rateLimited || accountSource.rateLimited,
      rateRetryAfterMs: Math.max(account.rateRetryAfterMs, accountSource.rateRetryAfterMs),
      lockRemainingMs: Math.max(account.lockRemainingMs, accountSource.lockRemainingMs),
      rateLimitedBy,
      lockedBy,
    };
  }

  async registerFailure(input: InternalAuthFailureInput): Promise<InternalAuthFailureResult> {
    assertScopes(input.scopes);
    const account = await registerFailureForScope(input.scopes.account, input);
    const accountSource = await registerFailureForScope(input.scopes.accountSource, input);
    const lockAppliedBy = account.lockApplied ? "account" : accountSource.lockApplied ? "account_source" : null;
    return {
      account,
      accountSource,
      failedAttempts: Math.max(account.failedAttempts, accountSource.failedAttempts),
      lockApplied: account.lockApplied || accountSource.lockApplied,
      lockRemainingMs: Math.max(account.lockRemainingMs, accountSource.lockRemainingMs),
      lockAppliedBy,
    };
  }

  async clearSourceFailures(input: {
    scope: InternalAuthAttemptScope;
    expiresAt: Date;
  }): Promise<void> {
    if (
      input.scope.kind !== "account_source"
      || !Number.isSafeInteger(input.scope.sourceBucket)
      || Number(input.scope.sourceBucket) < 0
      || Number(input.scope.sourceBucket) >= INTERNAL_AUTH_SOURCE_BUCKET_COUNT
    ) {
      throw new Error("Only account+source failure state may be cleared after successful authentication");
    }
    await InternalAuthAttemptStateModel.updateOne(
      {
        _id: input.scope.id,
        scopeKind: "account_source",
        accountKey: input.scope.accountKey,
        sourceKey: input.scope.sourceKey,
        sourceBucket: input.scope.sourceBucket,
      },
      { $set: { failedAttempts: 0, lastFailedAt: null, lockUntil: null, expiresAt: input.expiresAt } },
    );
  }
}
