import { beforeEach, describe, expect, it, vi } from "vitest";

function leanResult(value: unknown) {
  return { lean: vi.fn(async () => value) };
}

async function loadRepository(rows: unknown[]) {
  vi.resetModules();
  const findOneAndUpdate = vi.fn(() => leanResult(rows.shift() || null));
  const updateOne = vi.fn(async () => ({ matchedCount: 1, modifiedCount: 1 }));
  vi.doMock("../src/infrastructure/mongodb/models.js", () => ({
    InternalAuthAttemptStateModel: { findOneAndUpdate, updateOne },
  }));
  const { MongoInternalAuthAttemptRepository } = await import(
    "../src/infrastructure/mongodb/internalAuthAttemptRepository.js"
  );
  return { repository: new MongoInternalAuthAttemptRepository(), findOneAndUpdate, updateOne };
}

const scopes = {
  account: {
    id: "a".repeat(64),
    kind: "account" as const,
    accountKey: "b".repeat(64),
    sourceKey: "c".repeat(64),
    sourceBucket: null,
  },
  accountSource: {
    id: "d".repeat(64),
    kind: "account_source" as const,
    accountKey: "b".repeat(64),
    sourceKey: "e".repeat(64),
    sourceBucket: 17,
  },
};

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("MongoInternalAuthAttemptRepository", () => {
  it("atomically consumes a request and returns both rate and lock state", async () => {
    const now = new Date("2026-09-05T08:00:00.000Z");
    const expiresAt = new Date("2026-09-05T09:00:00.000Z");
    const { repository, findOneAndUpdate } = await loadRepository([
      {
        rateBlockedUntil: new Date(now.getTime() + 30_000),
        lockUntil: new Date(now.getTime() + 45_000),
      },
      {
        rateBlockedUntil: new Date(now.getTime() + 15_000),
        lockUntil: new Date(now.getTime() + 20_000),
      },
    ]);

    await expect(repository.consumeRequest({
      scopes,
      now,
      windowMs: 60_000,
      maxRequests: 5,
      blockMs: 120_000,
      expiresAt,
    })).resolves.toEqual({
      account: { rateLimited: true, rateRetryAfterMs: 30_000, lockRemainingMs: 45_000 },
      accountSource: { rateLimited: true, rateRetryAfterMs: 15_000, lockRemainingMs: 20_000 },
      rateLimited: true,
      rateRetryAfterMs: 30_000,
      lockRemainingMs: 45_000,
      rateLimitedBy: "account",
      lockedBy: "account",
    });

    expect(findOneAndUpdate).toHaveBeenCalledWith(
      { _id: scopes.account.id },
      expect.arrayContaining([
        expect.objectContaining({
          $set: expect.objectContaining({
            scopeKind: { $literal: "account" },
            accountKey: { $literal: scopes.account.accountKey },
            sourceBucket: { $literal: null },
          }),
        }),
        { $unset: ["_requestWasBlocked", "_requestWindowExpired"] },
      ]),
      { new: true, upsert: true, setDefaultsOnInsert: false, updatePipeline: true },
    );
    expect(findOneAndUpdate).toHaveBeenCalledWith(
      { _id: scopes.accountSource.id },
      expect.arrayContaining([
        expect.objectContaining({
          $set: expect.objectContaining({
            scopeKind: { $literal: "account_source" },
            sourceBucket: { $literal: 17 },
          }),
        }),
      ]),
      { new: true, upsert: true, setDefaultsOnInsert: false, updatePipeline: true },
    );
    expect(findOneAndUpdate).toHaveBeenCalledTimes(2);
  });

  it("atomically applies independent account and account-source failure budgets", async () => {
    const now = new Date("2026-09-05T08:00:00.000Z");
    const { repository, findOneAndUpdate } = await loadRepository([
      {
        failedAttempts: 0,
        lockUntil: new Date(now.getTime() + 120_000),
      },
      {
        failedAttempts: 2,
        lockUntil: null,
      },
    ]);

    await expect(repository.registerFailure({
      scopes,
      now,
      maxFailedAttempts: 3,
      lockoutMs: 120_000,
      expiresAt: new Date(now.getTime() + 180_000),
    })).resolves.toEqual({
      account: { failedAttempts: 3, lockApplied: true, lockRemainingMs: 120_000 },
      accountSource: { failedAttempts: 2, lockApplied: false, lockRemainingMs: 0 },
      failedAttempts: 3,
      lockApplied: true,
      lockRemainingMs: 120_000,
      lockAppliedBy: "account",
    });
    expect(findOneAndUpdate).toHaveBeenCalledTimes(2);
    expect(findOneAndUpdate.mock.calls[0][0]).toEqual({ _id: scopes.account.id });
    expect(findOneAndUpdate.mock.calls[1][0]).toEqual({ _id: scopes.accountSource.id });
    expect(JSON.stringify(findOneAndUpdate.mock.calls[0][1])).toContain("lastFailedAt");
  });

  it("clears only the successful account-and-source failure scope", async () => {
    const { repository, updateOne } = await loadRepository([]);
    const expiresAt = new Date("2026-09-05T09:00:00.000Z");
    await repository.clearSourceFailures({ scope: scopes.accountSource, expiresAt });
    expect(updateOne).toHaveBeenCalledWith(
      {
        _id: scopes.accountSource.id,
        scopeKind: "account_source",
        accountKey: scopes.accountSource.accountKey,
        sourceKey: scopes.accountSource.sourceKey,
        sourceBucket: scopes.accountSource.sourceBucket,
      },
      { $set: { failedAttempts: 0, lastFailedAt: null, lockUntil: null, expiresAt } },
    );
    await expect(repository.clearSourceFailures({ scope: scopes.account, expiresAt }))
      .rejects.toThrow("Only account+source failure state may be cleared");
    expect(updateOne).toHaveBeenCalledTimes(1);
  });
});
