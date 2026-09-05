import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  InternalAuthAttemptStateModel,
  InternalAuthTokenModel,
} from "../src/infrastructure/mongodb/models.js";

describe("internal auth token persistence invariants", () => {
  it("keeps MongoDB dependencies outside the application service", () => {
    const source = fs.readFileSync(
      path.resolve(process.cwd(), "src/services/internalAuth.ts"),
      "utf8",
    );
    expect(source).not.toContain("infrastructure/mongodb");
    expect(source).not.toContain("InternalAuthTokenModel");
    expect(source).not.toContain("withMongoTransaction");
    expect(source).toContain("InternalAuthTokenRepositoryPort");
  });

  it("enforces at most one active session per username", () => {
    const index = InternalAuthTokenModel.schema.indexes().find(([, options]) => (
      options.name === "unique_active_internal_auth_token_per_username"
    ));

    expect(index).toBeDefined();
    expect(index?.[0]).toEqual({ username: 1 });
    expect(index?.[1]).toMatchObject({
      unique: true,
      partialFilterExpression: { tokenActive: true },
    });
    expect(InternalAuthTokenModel.schema.options.autoIndex).toBe(false);
  });

  it("expires shared account-and-source attempt state in MongoDB", () => {
    const index = InternalAuthAttemptStateModel.schema.indexes().find(([keys, options]) => (
      keys.expiresAt === 1 && options.expireAfterSeconds === 0
    ));
    expect(index).toBeDefined();
    expect(InternalAuthAttemptStateModel.collection.collectionName).toBe("internal_auth_attempt_states");
    expect(InternalAuthAttemptStateModel.schema.path("scopeKind").options.enum).toEqual([
      "account",
      "account_source",
    ]);
    expect(InternalAuthAttemptStateModel.schema.path("sourceBucket").options).toMatchObject({
      min: 0,
      max: 63,
      immutable: true,
    });
  });

  it("reconciles legacy duplicates before synchronizing declared indexes", () => {
    const source = fs.readFileSync(
      path.resolve(process.cwd(), "src/infrastructure/mongodb/connection.ts"),
      "utf8",
    );
    const reconciliationCall = source.indexOf("await reconcileDuplicateActiveInternalAuthTokens()");
    const synchronizationCall = source.indexOf("await model.syncIndexes()", reconciliationCall);
    expect(reconciliationCall).toBeGreaterThan(-1);
    expect(synchronizationCall).toBeGreaterThan(reconciliationCall);
  });
});
