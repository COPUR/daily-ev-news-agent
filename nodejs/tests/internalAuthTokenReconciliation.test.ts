import { describe, expect, it, vi } from "vitest";
import { reconcileDuplicateActiveInternalAuthTokens } from "../src/infrastructure/mongodb/internalAuthTokenReconciliation.js";

describe("internal auth token reconciliation", () => {
  it("keeps the deterministic newest token and revokes every legacy loser", async () => {
    const reconciledAt = new Date("2026-09-05T07:00:00.000Z");
    const aggregate = vi.fn(async () => [
      { username: "alice", tokenIds: ["alice-new", "alice-old", "alice-oldest"] },
      { username: "bob", tokenIds: ["bob-new", "bob-old"] },
    ]);
    const updateMany = vi.fn()
      .mockResolvedValueOnce({ matchedCount: 2, modifiedCount: 2 })
      .mockResolvedValueOnce({ matchedCount: 1, modifiedCount: 1 });

    const result = await reconcileDuplicateActiveInternalAuthTokens(
      { aggregate, updateMany },
      reconciledAt,
    );

    expect(result).toEqual({ duplicateUsers: 2, revokedTokens: 3 });
    const pipeline = aggregate.mock.calls[0]?.[0];
    expect(pipeline).toContainEqual({ $sort: { username: 1, issuedAt: -1, _id: -1 } });
    expect(updateMany).toHaveBeenNthCalledWith(
      1,
      { _id: { $in: ["alice-old", "alice-oldest"] }, username: "alice", tokenActive: true },
      { $set: { tokenActive: false, revokedAt: reconciledAt, revokedReason: "legacy_duplicate_reconciliation" } },
    );
    expect(updateMany).toHaveBeenNthCalledWith(
      2,
      { _id: { $in: ["bob-old"] }, username: "bob", tokenActive: true },
      { $set: { tokenActive: false, revokedAt: reconciledAt, revokedReason: "legacy_duplicate_reconciliation" } },
    );
  });

  it("is an idempotent no-op after duplicates have been reconciled", async () => {
    const aggregate = vi.fn(async () => []);
    const updateMany = vi.fn(async () => ({ matchedCount: 0, modifiedCount: 0 }));

    await expect(reconcileDuplicateActiveInternalAuthTokens({ aggregate, updateMany }))
      .resolves.toEqual({ duplicateUsers: 0, revokedTokens: 0 });
    expect(updateMany).not.toHaveBeenCalled();
  });
});
