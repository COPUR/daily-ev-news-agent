import { describe, expect, it, vi } from "vitest";
import { ChannelModeService } from "../src/services/channels/service.js";
import type {
  ChannelConfigRecord,
  ChannelModeAuditRecord,
  ChannelModeRepositoryPort,
  ChannelPlatform,
} from "../src/services/channels/ports.js";
import {
  ShortsPublishingService,
  createDefaultShortsAdapters,
  shortsApprovalConfirmationPhrase,
} from "../src/services/shortsPublishing/index.js";
import { ShortsPublishReceiptModel } from "../src/infrastructure/mongodb/models.js";
import {
  MongoShortsOutboxStore,
  MongoShortsPublishIdempotencyStore,
  createMongoShortsPublishingDeps,
} from "../src/infrastructure/mongodb/shortsPublishingRepository.js";

function createDryRunChannelService(): ChannelModeService {
  const store = new Map<ChannelPlatform, ChannelConfigRecord>();
  const repo: ChannelModeRepositoryPort = {
    async listConfigs() {
      return [...store.values()];
    },
    async getConfig(platform) {
      return store.get(platform) ?? null;
    },
    async switchModeWithAudit(args) {
      const next: ChannelConfigRecord = {
        platform: args.platform,
        mode: args.toMode,
        version: (args.expectedVersion ?? 0) + 1,
        updatedBy: args.actor,
        updatedAt: args.now.toISOString(),
      };
      store.set(args.platform, next);
      const audit: ChannelModeAuditRecord = {
        auditId: `audit_${args.platform}_${next.version}`,
        channel: args.platform,
        fromMode: args.fromMode,
        toMode: args.toMode,
        actor: args.actor,
        role: args.role,
        reason: args.reason,
        occurredAt: args.now.toISOString(),
      };
      return { channel: next, audit };
    },
  };
  return new ChannelModeService(repo, {
    liveEnabled: () => false,
    defaultXMode: () => "dry-run",
  });
}

function validShortInput() {
  return {
    shortId: "short-den118-001",
    sourceRunId: "mpr_den118_001",
    articleId: "art_ev_den118",
    sourceUrl: "https://example.org/ev-den118",
    mediaPath: "renders/den118-001.mp4",
    aspectRatio: "9:16" as const,
    width: 1080,
    height: 1920,
    durationSeconds: 38,
    hook: "Avrupa şarj istasyonlarında yeni dönem",
    captions: [{ startS: 0, endS: 5, text: "Yeni hızlı şarj standardı devrede." }],
    hashtags: ["#ElektrikliAraç", "#HızlıŞarj"],
  };
}

describe("DEN-118 transactional MongoDB outbox & idempotency persistence for Shorts publishing", () => {
  it("defines a unique index on idempotencyKey on ShortsPublishReceiptModel", () => {
    const indexes = ShortsPublishReceiptModel.schema.indexes();
    const hasUniqueIdempotencyIndex = indexes.some(
      ([fields, options]) => fields.idempotencyKey === 1 && options?.unique === true,
    );
    expect(hasUniqueIdempotencyIndex).toBe(true);
  });

  it("commits outbox.enqueue and idempotency.save atomically in one transaction and deduplicates after restart", async () => {
    const committedReceipts = new Map<string, Record<string, unknown>>();
    const committedOutbox: Array<Record<string, unknown>> = [];
    const seenEventIds = new Set<string>();
    const fakeSession = { id: "tx-session-den118" };
    let stagedReceipts = new Map<string, Record<string, unknown>>();
    let stagedOutbox: Array<Record<string, unknown>> = [];
    let stagedEventIds = new Set<string>();

    const receiptModel = {
      findOne(filter: { idempotencyKey: string }) {
        return {
          lean: async () => committedReceipts.get(filter.idempotencyKey) ?? null,
        };
      },
      async create(docs: Array<Record<string, unknown>>, options?: { session?: unknown }) {
        expect(options?.session).toBe(fakeSession);
        const doc = docs[0];
        if (stagedReceipts.has(String(doc.idempotencyKey))) {
          const err = new Error("E11000 duplicate key error") as Error & { code?: number };
          err.code = 11000;
          throw err;
        }
        stagedReceipts.set(String(doc.idempotencyKey), doc);
        return [doc];
      },
    };

    const outboxModel = {
      async create(docs: Array<Record<string, unknown>>, options?: { session?: unknown }) {
        expect(options?.session).toBe(fakeSession);
        const doc = docs[0];
        const eventId = String(doc.eventId);
        if (stagedEventIds.has(eventId)) {
          const err = new Error(`E11000 duplicate key error on eventId: ${eventId}`) as Error & { code?: number };
          err.code = 11000;
          throw err;
        }
        stagedEventIds.add(eventId);
        stagedOutbox.push(doc);
        return docs;
      },
    };

    const idempotency = new MongoShortsPublishIdempotencyStore(receiptModel as never);
    const outbox = new MongoShortsOutboxStore(outboxModel as never);
    const deps = createMongoShortsPublishingDeps({
      channelModes: createDryRunChannelService(),
      idempotency,
      outbox,
      runInTransaction: async (work) => {
        stagedReceipts = new Map(committedReceipts);
        stagedOutbox = [...committedOutbox];
        stagedEventIds = new Set(seenEventIds);
        const res = await work({ session: fakeSession });
        committedReceipts.clear();
        for (const [k, v] of stagedReceipts.entries()) committedReceipts.set(k, v);
        committedOutbox.splice(0, committedOutbox.length, ...stagedOutbox);
        seenEventIds.clear();
        for (const id of stagedEventIds) seenEventIds.add(id);
        return res;
      },
    });

    const service1 = new ShortsPublishingService(createDefaultShortsAdapters(), deps);
    const first = await service1.publish({
      idempotencyKey: "den118-atomic-001",
      short: validShortInput(),
      approval: {
        status: "approved",
        approvedBy: "owner",
        approvedAt: "2026-12-15T01:58:00Z",
        confirmationPhrase: shortsApprovalConfirmationPhrase("short-den118-001"),
      },
      platforms: ["youtube_shorts", "x"],
      requestedMode: "dry-run",
    });

    expect(first.deduplicated).toBe(false);
    expect(committedOutbox).toHaveLength(1);
    expect(committedOutbox[0]?.topic).toBe("den.shorts.dispatched.v1");
    expect(committedReceipts.size).toBe(1);

    // Simulate process restart with fresh ShortsPublishingService instance reading same persisted store
    const serviceAfterRestart = new ShortsPublishingService(createDefaultShortsAdapters(), deps);
    const second = await serviceAfterRestart.publish({
      idempotencyKey: "den118-atomic-001",
      short: validShortInput(),
      approval: {
        status: "approved",
        approvedBy: "owner",
        approvedAt: "2026-12-15T01:58:00Z",
        confirmationPhrase: shortsApprovalConfirmationPhrase("short-den118-001"),
      },
      platforms: ["youtube_shorts", "x"],
      requestedMode: "dry-run",
    });

    expect(second.deduplicated).toBe(true);
    expect(committedOutbox).toHaveLength(1);

    // Distinct idempotencyKey after restart must emit a distinct unique eventId (no E11000 collision)
    const third = await serviceAfterRestart.publish({
      idempotencyKey: "den118-atomic-002",
      short: validShortInput(),
      approval: {
        status: "approved",
        approvedBy: "owner",
        approvedAt: "2026-12-15T01:58:00Z",
        confirmationPhrase: shortsApprovalConfirmationPhrase("short-den118-001"),
      },
      platforms: ["x"],
      requestedMode: "dry-run",
    });

    expect(third.deduplicated).toBe(false);
    expect(third.outboxEvent.eventId).not.toBe(first.outboxEvent.eventId);
    expect(committedOutbox).toHaveLength(2);
    expect(committedReceipts.size).toBe(2);
  });

  it("rolls back both outbox event and idempotency receipt when transactional save fails", async () => {
    const committedReceipts = new Map<string, Record<string, unknown>>();
    const committedOutbox: Array<Record<string, unknown>> = [];

    let txOutboxBuffer: Array<Record<string, unknown>> = [];
    let txReceiptBuffer = new Map<string, Record<string, unknown>>();

    const idempotency = new MongoShortsPublishIdempotencyStore({
      findOne: (filter: { idempotencyKey: string }) => ({
        lean: async () => committedReceipts.get(filter.idempotencyKey) ?? null,
      }),
      create: async () => {
        throw new Error("simulated write failure during idempotency save");
      },
    } as never);

    const outbox = new MongoShortsOutboxStore({
      create: async (docs: Array<Record<string, unknown>>, options?: { session?: unknown }) => {
        expect(options?.session).toBeDefined();
        txOutboxBuffer.push(docs[0]);
        return docs;
      },
    } as never);

    const deps = createMongoShortsPublishingDeps({
      channelModes: createDryRunChannelService(),
      idempotency,
      outbox,
      runInTransaction: async (work) => {
        txOutboxBuffer = [...committedOutbox];
        txReceiptBuffer = new Map(committedReceipts);
        try {
          const result = await work({ session: { id: "tx-rollback" } });
          committedOutbox.splice(0, committedOutbox.length, ...txOutboxBuffer);
          committedReceipts.clear();
          for (const [k, v] of txReceiptBuffer.entries()) committedReceipts.set(k, v);
          return result;
        } catch (error) {
          // Roll back buffered transaction writes
          txOutboxBuffer = [];
          txReceiptBuffer.clear();
          throw error;
        }
      },
    });

    const service = new ShortsPublishingService(createDefaultShortsAdapters(), deps);
    await expect(
      service.publish({
        idempotencyKey: "den118-rollback-001",
        short: validShortInput(),
        approval: {
          status: "approved",
          approvedBy: "owner",
          approvedAt: "2026-12-15T01:58:00Z",
          confirmationPhrase: shortsApprovalConfirmationPhrase("short-den118-001"),
        },
        platforms: ["x"],
        requestedMode: "dry-run",
      }),
    ).rejects.toThrow("simulated write failure during idempotency save");

    expect(committedOutbox).toHaveLength(0);
    expect(committedReceipts.size).toBe(0);
  });
});
