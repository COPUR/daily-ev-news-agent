import {
  RuntimeSecretModel,
  XOAuthAttemptModel,
  XOAuthConnectionModel,
} from "./models.js";
import { withMongoTransaction } from "./connection.js";
import {
  decryptRuntimeSecret,
  encryptRuntimeSecret,
  resolveRuntimeSecretMasterKey,
} from "../security/runtimeSecretCrypto.js";
import type { XOAuthConnection, XOAuthRepositoryPort } from "../../services/xOAuth/ports.js";
import { env } from "../../config/env.js";

const CONNECTION_ID = "x-oauth2";
export const X_OAUTH_TOKEN_BUNDLE_SECRET_KEY = "TWITTER_OAUTH2_TOKEN_BUNDLE";

type StoredTokenBundle = {
  accessToken: string;
  refreshToken: string;
};

function encrypted(value: string): string {
  return encryptRuntimeSecret(value, resolveRuntimeSecretMasterKey(true));
}

function decrypted(value: string): string {
  return decryptRuntimeSecret(value, resolveRuntimeSecretMasterKey(true));
}

function parseTokenBundle(payload: string): StoredTokenBundle {
  const parsed = JSON.parse(payload) as Partial<StoredTokenBundle>;
  if (!parsed.accessToken || !parsed.refreshToken) throw new Error("invalid X OAuth token bundle");
  return { accessToken: parsed.accessToken, refreshToken: parsed.refreshToken };
}

export class MongooseXOAuthRepository implements XOAuthRepositoryPort {
  async saveAttempt(attempt: { stateHash: string; codeVerifier: string; expiresAt: Date }): Promise<void> {
    await XOAuthAttemptModel.updateOne(
      { _id: attempt.stateHash },
      {
        $set: {
          encryptedCodeVerifier: encrypted(attempt.codeVerifier),
          expiresAt: attempt.expiresAt,
        },
      },
      { upsert: true },
    );
  }

  async consumeAttempt(stateHash: string, now: Date): Promise<{ codeVerifier: string } | null> {
    const row = await XOAuthAttemptModel.findOneAndDelete({
      _id: stateHash,
      expiresAt: { $gt: now },
    }).lean() as { encryptedCodeVerifier?: string } | null;
    return row?.encryptedCodeVerifier
      ? { codeVerifier: decrypted(row.encryptedCodeVerifier) }
      : null;
  }

  async loadConnection(): Promise<XOAuthConnection | null> {
    const [metadata, tokenRow] = await Promise.all([
      XOAuthConnectionModel.findOne({ _id: CONNECTION_ID, status: "active" }).lean() as Promise<Record<string, any> | null>,
      RuntimeSecretModel.findById(X_OAUTH_TOKEN_BUNDLE_SECRET_KEY).lean() as Promise<Record<string, any> | null>,
    ]);
    if (!metadata || !tokenRow?.encryptedValue) return null;
    const tokens = parseTokenBundle(decrypted(String(tokenRow.encryptedValue)));
    return {
      status: "active",
      accountId: String(metadata.accountId),
      username: String(metadata.username),
      scopes: Array.isArray(metadata.scopes) ? metadata.scopes.map(String) : [],
      tokenType: String(metadata.tokenType || "bearer"),
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      accessTokenExpiresAt: new Date(metadata.accessTokenExpiresAt),
      connectedAt: new Date(metadata.connectedAt),
      refreshedAt: metadata.refreshedAt ? new Date(metadata.refreshedAt) : null,
    };
  }

  async saveConnection(connection: XOAuthConnection): Promise<void> {
    const encryptedValue = encrypted(JSON.stringify({
      accessToken: connection.accessToken,
      refreshToken: connection.refreshToken,
    } satisfies StoredTokenBundle));
    await withMongoTransaction(async (session) => {
      await RuntimeSecretModel.updateOne(
        { _id: X_OAUTH_TOKEN_BUNDLE_SECRET_KEY },
        { $set: { encryptedValue, maskedPreview: "managed OAuth2 token bundle" } },
        { upsert: true, session },
      );
      await XOAuthConnectionModel.updateOne(
        { _id: CONNECTION_ID },
        {
          $set: {
            status: "active",
            accountId: connection.accountId,
            username: connection.username,
            scopes: connection.scopes,
            tokenType: connection.tokenType,
            accessTokenExpiresAt: connection.accessTokenExpiresAt,
            connectedAt: connection.connectedAt,
            refreshedAt: connection.refreshedAt,
            disconnectedAt: null,
          },
        },
        { upsert: true, session },
      );
    });
  }

  async disconnect(now: Date): Promise<void> {
    await withMongoTransaction(async (session) => {
      await RuntimeSecretModel.deleteOne({ _id: X_OAUTH_TOKEN_BUNDLE_SECRET_KEY }, { session });
      await XOAuthConnectionModel.updateOne(
        { _id: CONNECTION_ID },
        { $set: { status: "disconnected", disconnectedAt: now } },
        { session },
      );
    });
    delete process.env[X_OAUTH_TOKEN_BUNDLE_SECRET_KEY];
    (env as Record<string, unknown>)[X_OAUTH_TOKEN_BUNDLE_SECRET_KEY] = undefined;
  }
}
