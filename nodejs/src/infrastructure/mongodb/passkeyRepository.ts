import {
  InternalAuthPasskeyChallengeModel,
  InternalAuthPasskeyModel,
} from "./models.js";
import { PasskeyCredentialConflictError } from "../../services/passkeyAuth/ports.js";
import type {
  PasskeyCeremony,
  PasskeyChallengeRecord,
  PasskeyCredentialRecord,
  PasskeyRepositoryPort,
} from "../../services/passkeyAuth/ports.js";

function publicKeyBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return new Uint8Array(value);
  const nested = (value as { buffer?: unknown } | null)?.buffer;
  if (nested instanceof Uint8Array) return new Uint8Array(nested);
  if (nested instanceof ArrayBuffer) return new Uint8Array(nested);
  return new Uint8Array(Buffer.from(value as any));
}

function credentialRecord(row: Record<string, any>): PasskeyCredentialRecord {
  return {
    credentialId: String(row._id),
    publicKey: publicKeyBytes(row.publicKey),
    counter: Number(row.counter || 0),
    username: String(row.username),
    userHandle: String(row.userHandle),
    rpId: String(row.rpId),
    displayName: String(row.displayName),
    deviceType: String(row.deviceType),
    backedUp: Boolean(row.backedUp),
    transports: Array.isArray(row.transports) ? row.transports.map(String) : [],
    bootstrapCredential: Boolean(row.bootstrapCredential),
    createdAt: new Date(row.createdAt),
    lastUsedAt: row.lastUsedAt ? new Date(row.lastUsedAt) : null,
  };
}

function challengeRecord(row: Record<string, any>): PasskeyChallengeRecord {
  return {
    id: String(row._id),
    ceremony: row.ceremony,
    challenge: String(row.challenge),
    origin: String(row.origin),
    rpId: String(row.rpId),
    username: String(row.username),
    userHandle: row.userHandle ? String(row.userHandle) : null,
    authorization: row.authorization,
    sessionSubject: row.sessionSubject ? String(row.sessionSubject) : null,
    sessionJti: row.sessionJti ? String(row.sessionJti) : null,
    expiresAt: new Date(row.expiresAt),
  };
}

function isDuplicateKey(error: unknown): boolean {
  return Number((error as { code?: unknown } | null)?.code) === 11000;
}

export class MongoPasskeyRepository implements PasskeyRepositoryPort {
  async countCredentials(): Promise<number> {
    return InternalAuthPasskeyModel.countDocuments();
  }

  async findUserHandle(username: string): Promise<string | null> {
    const row = await InternalAuthPasskeyModel.findOne({ username })
      .select({ userHandle: 1 })
      .lean() as Record<string, any> | null;
    return row?.userHandle ? String(row.userHandle) : null;
  }

  async listCredentialsByRpId(rpId: string): Promise<PasskeyCredentialRecord[]> {
    const rows = await InternalAuthPasskeyModel.find({ rpId }).sort({ createdAt: 1 }).lean() as Record<string, any>[];
    return rows.map(credentialRecord);
  }

  async listCredentialsByUsername(username: string): Promise<PasskeyCredentialRecord[]> {
    const rows = await InternalAuthPasskeyModel.find({ username }).sort({ createdAt: 1 }).lean() as Record<string, any>[];
    return rows.map(credentialRecord);
  }

  async findCredential(credentialId: string): Promise<PasskeyCredentialRecord | null> {
    const row = await InternalAuthPasskeyModel.findById(credentialId).lean() as Record<string, any> | null;
    return row ? credentialRecord(row) : null;
  }

  async createCredential(credential: PasskeyCredentialRecord): Promise<void> {
    try {
      await InternalAuthPasskeyModel.create({
        _id: credential.credentialId,
        publicKey: Buffer.from(credential.publicKey),
        counter: credential.counter,
        username: credential.username,
        userHandle: credential.userHandle,
        rpId: credential.rpId,
        displayName: credential.displayName,
        deviceType: credential.deviceType,
        backedUp: credential.backedUp,
        transports: credential.transports,
        bootstrapCredential: credential.bootstrapCredential,
        bootstrapMarker: credential.bootstrapCredential ? credential.username : undefined,
        lastUsedAt: credential.lastUsedAt,
        createdAt: credential.createdAt,
      });
    } catch (error) {
      if (!isDuplicateKey(error)) throw error;
      throw new PasskeyCredentialConflictError();
    }
  }

  async deleteCredential(credentialId: string, username: string): Promise<boolean> {
    const result = await InternalAuthPasskeyModel.deleteOne({ _id: credentialId, username });
    return result.deletedCount === 1;
  }

  async updateCredentialUsage(
    credentialId: string,
    expectedCounter: number,
    newCounter: number,
    backedUp: boolean,
    usedAt: Date,
  ): Promise<boolean> {
    const result = await InternalAuthPasskeyModel.updateOne(
      { _id: credentialId, counter: expectedCounter },
      {
        $set: { counter: newCounter, backedUp, lastUsedAt: usedAt },
      },
    );
    return result.matchedCount === 1;
  }

  async createChallenge(challenge: PasskeyChallengeRecord): Promise<void> {
    await InternalAuthPasskeyChallengeModel.create({
      _id: challenge.id,
      ceremony: challenge.ceremony,
      challenge: challenge.challenge,
      origin: challenge.origin,
      rpId: challenge.rpId,
      username: challenge.username,
      userHandle: challenge.userHandle,
      authorization: challenge.authorization,
      sessionSubject: challenge.sessionSubject,
      sessionJti: challenge.sessionJti,
      expiresAt: challenge.expiresAt,
    });
  }

  async consumeChallenge(id: string, ceremony: PasskeyCeremony, now: Date): Promise<PasskeyChallengeRecord | null> {
    const row = await InternalAuthPasskeyChallengeModel.findOneAndDelete({
      _id: id,
      ceremony,
      expiresAt: { $gt: now },
    }).lean() as Record<string, any> | null;
    return row ? challengeRecord(row) : null;
  }
}
