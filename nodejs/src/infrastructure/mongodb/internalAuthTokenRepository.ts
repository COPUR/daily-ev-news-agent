import { withMongoTransaction } from "./connection.js";
import { InternalAuthTokenModel } from "./models.js";
import type {
  InternalAuthTokenMatch,
  InternalAuthTokenMatchResult,
  InternalAuthTokenRecord,
  InternalAuthTokenRepositoryPort,
  NewInternalAuthToken,
} from "../../services/internalAuth/ports.js";

function asDate(value: unknown, field: string): Date {
  const date = value instanceof Date ? value : new Date(String(value ?? ""));
  if (!Number.isFinite(date.getTime())) {
    throw new Error(`Malformed internal auth token ${field}`);
  }
  return date;
}

function toRecord(row: Record<string, unknown>): InternalAuthTokenRecord {
  const username = String(row.username ?? "").trim();
  const jti = String(row.jti ?? "").trim();
  if (!username || !jti) throw new Error("Malformed internal auth token identity");
  return {
    username,
    jti,
    issuedAt: asDate(row.issuedAt, "issuedAt"),
    expiresAt: asDate(row.expiresAt, "expiresAt"),
  };
}

export class MongoInternalAuthTokenRepository implements InternalAuthTokenRepositoryPort {
  async replaceActiveToken(token: NewInternalAuthToken, replacedAt: Date): Promise<void> {
    await withMongoTransaction(async (session) => {
      await InternalAuthTokenModel.updateMany(
        {
          username: token.username,
          tokenActive: true,
          $or: [{ expiresAt: { $lte: replacedAt } }, { revokedAt: { $ne: null } }],
        },
        {
          $set: {
            tokenActive: false,
            revokedAt: replacedAt,
            revokedReason: "expired_or_revoked_cleanup",
          },
        },
        { session },
      );

      await InternalAuthTokenModel.updateMany(
        { username: token.username, tokenActive: true },
        {
          $set: {
            tokenActive: false,
            revokedAt: replacedAt,
            revokedReason: "replaced_on_authenticate",
          },
        },
        { session },
      );

      await InternalAuthTokenModel.create([{
        username: token.username,
        jti: token.jti,
        tokenHash: token.tokenHash,
        tokenActive: true,
        issuedAt: token.issuedAt,
        expiresAt: token.expiresAt,
      }], { session });
    });
  }

  async matchActiveTokenAndTouch(input: InternalAuthTokenMatch): Promise<InternalAuthTokenMatchResult> {
    const row = await InternalAuthTokenModel.findOneAndUpdate(
      {
        jti: input.jti,
        username: input.username,
        tokenHash: input.tokenHash,
        tokenActive: true,
        revokedAt: null,
        expiresAt: { $gt: input.now },
      },
      { $set: { lastUsedAt: input.now } },
      { new: true },
    ).lean() as Record<string, unknown> | null;

    if (row) return { kind: "matched", token: toRecord(row) };

    // This read classifies a denial only. It cannot turn a conditional-update
    // miss into authorization, so a concurrent revoke/replacement stays closed.
    const diagnostic = await InternalAuthTokenModel.findOne({ jti: input.jti }).lean() as
      | Record<string, unknown>
      | null;
    if (!diagnostic || diagnostic.tokenActive !== true || diagnostic.revokedAt != null) {
      return { kind: "miss", reason: "inactive" };
    }
    if (String(diagnostic.username ?? "") !== input.username) {
      return { kind: "miss", reason: "subject_mismatch" };
    }
    if (String(diagnostic.tokenHash ?? "") !== input.tokenHash) {
      return { kind: "miss", reason: "hash_mismatch" };
    }

    const expiresAt = asDate(diagnostic.expiresAt, "expiresAt");
    if (expiresAt.getTime() <= input.now.getTime()) {
      const result = await InternalAuthTokenModel.updateOne(
        {
          jti: input.jti,
          username: input.username,
          tokenHash: input.tokenHash,
          tokenActive: true,
          revokedAt: null,
          expiresAt: { $lte: input.now },
        },
        {
          $set: {
            tokenActive: false,
            revokedAt: input.now,
            revokedReason: "expired",
            lastUsedAt: input.now,
          },
        },
      );
      return result.matchedCount === 1
        ? { kind: "miss", reason: "expired" }
        : { kind: "miss", reason: "inactive" };
    }

    // A valid-looking diagnostic row after the atomic miss can only reflect a
    // concurrent state change or malformed persistence state. Never authorize.
    return { kind: "miss", reason: "inactive" };
  }

  async revokeActiveToken(input: {
    jti: string;
    username: string;
    revokedAt: Date;
    reason: "logout";
  }): Promise<boolean> {
    const result = await InternalAuthTokenModel.updateOne(
      { jti: input.jti, username: input.username, tokenActive: true, revokedAt: null },
      {
        $set: {
          tokenActive: false,
          revokedAt: input.revokedAt,
          revokedReason: input.reason,
          lastUsedAt: input.revokedAt,
        },
      },
    );
    return result.matchedCount === 1;
  }
}
