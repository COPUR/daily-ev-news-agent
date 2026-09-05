import { describe, expect, it, vi } from "vitest";
import {
  legacyLocalLlmOwnerFilter,
  migrateLegacyLocalLlmOwnership,
} from "../src/infrastructure/mongodb/localLlmOwnershipMigration.js";

describe("legacy Local LLM ownership migration", () => {
  it("conditionally and idempotently assigns both legacy collections", async () => {
    const promptUpdate = vi.fn(async () => ({ matchedCount: 3, modifiedCount: 3 }));
    const sessionUpdate = vi.fn(async () => ({ matchedCount: 2, modifiedCount: 2 }));
    const ownerId = `oauth:v1:${"a".repeat(43)}`;

    await expect(migrateLegacyLocalLlmOwnership(ownerId, {
      promptRuns: { updateMany: promptUpdate },
      chatSessions: { updateMany: sessionUpdate },
    })).resolves.toEqual({
      promptRuns: { matched: 3, modified: 3 },
      chatSessions: { matched: 2, modified: 2 },
    });

    for (const update of [promptUpdate, sessionUpdate]) {
      expect(update).toHaveBeenCalledWith(
        legacyLocalLlmOwnerFilter(),
        { $set: { ownerId } },
        undefined,
      );
    }

    promptUpdate.mockResolvedValueOnce({ matchedCount: 0, modifiedCount: 0 });
    sessionUpdate.mockResolvedValueOnce({ matchedCount: 0, modifiedCount: 0 });
    await expect(migrateLegacyLocalLlmOwnership(ownerId, {
      promptRuns: { updateMany: promptUpdate },
      chatSessions: { updateMany: sessionUpdate },
    })).resolves.toEqual({
      promptRuns: { matched: 0, modified: 0 },
      chatSessions: { matched: 0, modified: 0 },
    });
  });

  it("rejects an unrecognized owner partition before writing", async () => {
    const updateMany = vi.fn();
    await expect(migrateLegacyLocalLlmOwnership("attacker-selected-owner", {
      promptRuns: { updateMany },
      chatSessions: { updateMany },
    })).rejects.toThrow(/target owner is invalid/i);
    expect(updateMany).not.toHaveBeenCalled();
  });
});
