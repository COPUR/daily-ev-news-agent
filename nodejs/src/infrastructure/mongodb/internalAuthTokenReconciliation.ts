import { InternalAuthTokenModel } from "./models.js";

type DuplicateActiveTokenGroup = {
  username: string;
  tokenIds: unknown[];
};

type InternalAuthTokenReconciliationModel = {
  aggregate(pipeline: Record<string, unknown>[]): PromiseLike<DuplicateActiveTokenGroup[]>;
  updateMany(
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
  ): PromiseLike<{ modifiedCount?: number }>;
};

export type InternalAuthTokenReconciliationResult = {
  duplicateUsers: number;
  revokedTokens: number;
};

const RECONCILIATION_BATCH_SIZE = 500;

/**
 * Idempotently repairs the legacy state that allowed several active tokens for
 * one username. The newest issuedAt wins; ObjectId descending is the stable
 * tie-breaker. Conditional loser updates make concurrent/repeated runs safe.
 */
export async function reconcileDuplicateActiveInternalAuthTokens(
  model: InternalAuthTokenReconciliationModel = InternalAuthTokenModel as unknown as InternalAuthTokenReconciliationModel,
  reconciledAt = new Date(),
): Promise<InternalAuthTokenReconciliationResult> {
  const groups = await model.aggregate([
    { $match: { tokenActive: true } },
    { $sort: { username: 1, issuedAt: -1, _id: -1 } },
    {
      $group: {
        _id: "$username",
        tokenIds: { $push: "$_id" },
        activeCount: { $sum: 1 },
      },
    },
    { $match: { activeCount: { $gt: 1 } } },
    { $project: { _id: 0, username: "$_id", tokenIds: 1 } },
    { $sort: { username: 1 } },
  ]);

  let revokedTokens = 0;
  for (const group of groups) {
    const loserIds = Array.isArray(group.tokenIds) ? group.tokenIds.slice(1) : [];
    for (let offset = 0; offset < loserIds.length; offset += RECONCILIATION_BATCH_SIZE) {
      const batch = loserIds.slice(offset, offset + RECONCILIATION_BATCH_SIZE);
      if (batch.length === 0) continue;
      const result = await model.updateMany(
        { _id: { $in: batch }, username: group.username, tokenActive: true },
        {
          $set: {
            tokenActive: false,
            revokedAt: reconciledAt,
            revokedReason: "legacy_duplicate_reconciliation",
          },
        },
      );
      revokedTokens += Math.max(0, Number(result.modifiedCount ?? 0));
    }
  }

  return { duplicateUsers: groups.length, revokedTokens };
}
