import type { ClientSession } from "mongoose";
import {
  LocalLlmChatSessionModel,
  LocalLlmPromptRunModel,
} from "./models.js";

type UpdateResult = {
  matchedCount?: number;
  modifiedCount?: number;
};

type LegacyOwnerCollection = {
  updateMany(
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    options?: { session?: ClientSession },
  ): PromiseLike<UpdateResult>;
};

export type LocalLlmOwnershipMigrationResult = {
  promptRuns: { matched: number; modified: number };
  chatSessions: { matched: number; modified: number };
};

export function legacyLocalLlmOwnerFilter(): Record<string, unknown> {
  return {
    $or: [
      { ownerId: { $exists: false } },
      { ownerId: null },
      { ownerId: "" },
    ],
  };
}

function assertTargetOwnerId(value: string): void {
  if (value === "local:v1:operator") return;
  if (/^oauth:v1:[A-Za-z0-9_-]{43}$/.test(value)) return;
  throw new Error("Local LLM migration target owner is invalid");
}

function counts(result: UpdateResult): { matched: number; modified: number } {
  return {
    matched: Math.max(0, Number(result.matchedCount ?? 0)),
    modified: Math.max(0, Number(result.modifiedCount ?? 0)),
  };
}

/**
 * Idempotently assigns legacy ownerless prompt/session records to one explicitly
 * chosen owner. Raw collections are intentional: Mongoose's immutable ownerId
 * rule protects normal writes but must not strip this one reviewed migration.
 */
export async function migrateLegacyLocalLlmOwnership(
  ownerId: string,
  options: {
    promptRuns?: LegacyOwnerCollection;
    chatSessions?: LegacyOwnerCollection;
    session?: ClientSession;
  } = {},
): Promise<LocalLlmOwnershipMigrationResult> {
  assertTargetOwnerId(ownerId);
  const promptRuns = options.promptRuns
    ?? (LocalLlmPromptRunModel.collection as unknown as LegacyOwnerCollection);
  const chatSessions = options.chatSessions
    ?? (LocalLlmChatSessionModel.collection as unknown as LegacyOwnerCollection);
  const update = { $set: { ownerId } };
  const updateOptions = options.session ? { session: options.session } : undefined;
  // MongoDB does not support parallel operations within one transaction.
  const promptResult = await promptRuns.updateMany(legacyLocalLlmOwnerFilter(), update, updateOptions);
  const sessionResult = await chatSessions.updateMany(legacyLocalLlmOwnerFilter(), update, updateOptions);
  return {
    promptRuns: counts(promptResult),
    chatSessions: counts(sessionResult),
  };
}
