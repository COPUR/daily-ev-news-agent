import { beforeEach, describe, expect, it, vi } from "vitest";

function leanResult(value: unknown) {
  return { lean: vi.fn(async () => value) };
}

async function loadRepository(overrides: Record<string, unknown> = {}) {
  vi.resetModules();
  const model = {
    updateMany: vi.fn(async () => ({ matchedCount: 0, modifiedCount: 0 })),
    create: vi.fn(async () => []),
    findOneAndUpdate: vi.fn(() => leanResult(null)),
    findOne: vi.fn(() => leanResult(null)),
    updateOne: vi.fn(async () => ({ matchedCount: 1, modifiedCount: 1 })),
    ...overrides,
  };
  const session = { id: "internal-auth-transaction" };
  const withMongoTransaction = vi.fn(async (work: (value: unknown) => Promise<unknown>) => work(session));
  vi.doMock("../src/infrastructure/mongodb/models.js", () => ({ InternalAuthTokenModel: model }));
  vi.doMock("../src/infrastructure/mongodb/connection.js", () => ({ withMongoTransaction }));
  const { MongoInternalAuthTokenRepository } = await import(
    "../src/infrastructure/mongodb/internalAuthTokenRepository.js"
  );
  return {
    repository: new MongoInternalAuthTokenRepository(),
    model,
    session,
    withMongoTransaction,
  };
}

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("MongoInternalAuthTokenRepository", () => {
  it("replaces the active token atomically inside one Mongo transaction", async () => {
    const { repository, model, session, withMongoTransaction } = await loadRepository();
    const now = new Date("2026-09-05T07:00:00.000Z");
    const issuedAt = new Date("2026-09-05T06:59:59.000Z");
    const expiresAt = new Date("2026-09-05T07:14:59.000Z");

    await repository.replaceActiveToken({
      username: "internal-admin",
      jti: "jti-new",
      tokenHash: "a".repeat(64),
      issuedAt,
      expiresAt,
    }, now);

    expect(withMongoTransaction).toHaveBeenCalledTimes(1);
    expect(model.updateMany).toHaveBeenCalledTimes(2);
    expect(model.updateMany).toHaveBeenNthCalledWith(
      2,
      { username: "internal-admin", tokenActive: true },
      { $set: { tokenActive: false, revokedAt: now, revokedReason: "replaced_on_authenticate" } },
      { session },
    );
    expect(model.create).toHaveBeenCalledWith([
      expect.objectContaining({
        username: "internal-admin",
        jti: "jti-new",
        tokenHash: "a".repeat(64),
        tokenActive: true,
        issuedAt,
        expiresAt,
      }),
    ], { session });
  });

  it("authorizes only through an atomic conditional find-and-touch", async () => {
    const now = new Date("2026-09-05T07:00:00.000Z");
    const row = {
      username: "internal-admin",
      jti: "jti-1",
      issuedAt: new Date("2026-09-05T06:59:00.000Z"),
      expiresAt: new Date("2026-09-05T07:15:00.000Z"),
    };
    const findOneAndUpdate = vi.fn(() => leanResult(row));
    const { repository, model } = await loadRepository({ findOneAndUpdate });

    const result = await repository.matchActiveTokenAndTouch({
      jti: "jti-1",
      username: "internal-admin",
      tokenHash: "b".repeat(64),
      now,
    });

    expect(result).toEqual({ kind: "matched", token: row });
    expect(findOneAndUpdate).toHaveBeenCalledWith(
      {
        jti: "jti-1",
        username: "internal-admin",
        tokenHash: "b".repeat(64),
        tokenActive: true,
        revokedAt: null,
        expiresAt: { $gt: now },
      },
      { $set: { lastUsedAt: now } },
      { new: true },
    );
    expect(model.findOne).not.toHaveBeenCalled();
  });

  it("keeps a conditional-update miss denied even when diagnostics look valid", async () => {
    const now = new Date("2026-09-05T07:00:00.000Z");
    const { repository } = await loadRepository({
      findOneAndUpdate: vi.fn(() => leanResult(null)),
      findOne: vi.fn(() => leanResult({
        username: "internal-admin",
        jti: "jti-raced",
        tokenHash: "c".repeat(64),
        tokenActive: true,
        revokedAt: null,
        expiresAt: new Date("2026-09-05T07:15:00.000Z"),
      })),
    });

    await expect(repository.matchActiveTokenAndTouch({
      jti: "jti-raced",
      username: "internal-admin",
      tokenHash: "c".repeat(64),
      now,
    })).resolves.toEqual({ kind: "miss", reason: "inactive" });
  });

  it("atomically marks an exact expired record and reports expiration", async () => {
    const now = new Date("2026-09-05T07:00:00.000Z");
    const updateOne = vi.fn(async () => ({ matchedCount: 1, modifiedCount: 1 }));
    const { repository } = await loadRepository({
      findOneAndUpdate: vi.fn(() => leanResult(null)),
      findOne: vi.fn(() => leanResult({
        username: "internal-admin",
        jti: "jti-expired",
        tokenHash: "d".repeat(64),
        tokenActive: true,
        revokedAt: null,
        expiresAt: new Date("2026-09-05T06:59:59.000Z"),
      })),
      updateOne,
    });

    const result = await repository.matchActiveTokenAndTouch({
      jti: "jti-expired",
      username: "internal-admin",
      tokenHash: "d".repeat(64),
      now,
    });

    expect(result).toEqual({ kind: "miss", reason: "expired" });
    expect(updateOne).toHaveBeenCalledWith(
      expect.objectContaining({
        jti: "jti-expired",
        username: "internal-admin",
        tokenHash: "d".repeat(64),
        tokenActive: true,
        expiresAt: { $lte: now },
      }),
      expect.objectContaining({ $set: expect.objectContaining({ revokedReason: "expired" }) }),
    );
  });

  it("revokes logout by active jti and username", async () => {
    const now = new Date("2026-09-05T07:00:00.000Z");
    const { repository, model } = await loadRepository();
    await expect(repository.revokeActiveToken({
      jti: "jti-logout",
      username: "internal-admin",
      revokedAt: now,
      reason: "logout",
    })).resolves.toBe(true);
    expect(model.updateOne).toHaveBeenCalledWith(
      { jti: "jti-logout", username: "internal-admin", tokenActive: true, revokedAt: null },
      { $set: { tokenActive: false, revokedAt: now, revokedReason: "logout", lastUsedAt: now } },
    );
  });
});
