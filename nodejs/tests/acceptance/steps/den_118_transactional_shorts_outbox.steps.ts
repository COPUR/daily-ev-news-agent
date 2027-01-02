import assert from "node:assert/strict";
import { Given, Then, When } from "@cucumber/cucumber";
import { ChannelModeService } from "../../../src/services/channels/service.js";
import type {
  ChannelConfigRecord,
  ChannelModeAuditRecord,
  ChannelModeRepositoryPort,
  ChannelPlatform,
} from "../../../src/services/channels/ports.js";
import {
  ShortsPublishingService,
  createDefaultShortsAdapters,
  shortsApprovalConfirmationPhrase,
} from "../../../src/services/shortsPublishing/index.js";
import {
  MongoShortsOutboxStore,
  MongoShortsPublishIdempotencyStore,
  createMongoShortsPublishingDeps,
} from "../../../src/infrastructure/mongodb/shortsPublishingRepository.js";
import type { DenAcceptanceWorld } from "../support/world.js";

type Den118State = {
  committedReceipts: Map<string, Record<string, unknown>>;
  committedOutbox: Array<Record<string, unknown>>;
  rollbackReceipts: Map<string, Record<string, unknown>>;
  rollbackOutbox: Array<Record<string, unknown>>;
  commitResult: Record<string, unknown> | null;
  rollbackError: Error | null;
};

const states = new WeakMap<DenAcceptanceWorld, Den118State>();

function getState(world: DenAcceptanceWorld): Den118State {
  const existing = states.get(world);
  if (existing) return existing;
  const created: Den118State = {
    committedReceipts: new Map(),
    committedOutbox: [],
    rollbackReceipts: new Map(),
    rollbackOutbox: [],
    commitResult: null,
    rollbackError: null,
  };
  states.set(world, created);
  return created;
}

function dryRunChannels(): ChannelModeService {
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

Given("a MongoDB-backed Shorts idempotency and outbox repository", function () {
  getState(this as DenAcceptanceWorld);
});

When("Shorts dispatch persists its receipt and outbox event in one transaction", async function () {
  const state = getState(this as DenAcceptanceWorld);
  const shortInput = {
    shortId: "short-den118-bdd",
    sourceRunId: "mpr_den118_bdd",
    articleId: "art_ev_den118_bdd",
    sourceUrl: "https://example.org/ev-den118-bdd",
    mediaPath: "renders/den118-bdd.mp4",
    aspectRatio: "9:16" as const,
    width: 1080,
    height: 1920,
    durationSeconds: 35,
    hook: "Hızlı şarj ağı genişliyor",
    captions: [{ startS: 0, endS: 4, text: "Yeni koridor devrede." }],
    hashtags: ["#ElektrikliAraç", "#HızlıŞarj"],
  };

  let stagedOutbox: Array<Record<string, unknown>> = [];
  let stagedReceipts = new Map<string, Record<string, unknown>>();
  const committedEventIds = new Set<string>();
  let stagedEventIds = new Set<string>();
  const txDeps = createMongoShortsPublishingDeps({
    channelModes: dryRunChannels(),
    idempotency: new MongoShortsPublishIdempotencyStore({
      findOne: (f: { idempotencyKey: string }) => ({
        lean: async () => state.committedReceipts.get(f.idempotencyKey) ?? null,
      }),
      create: async (docs: Array<Record<string, unknown>>, opts?: { session?: unknown }) => {
        assert.ok(opts?.session, "expected MongoDB transaction session on receipt create");
        stagedReceipts.set(String(docs[0].idempotencyKey), docs[0]);
        return docs;
      },
    } as never),
    outbox: new MongoShortsOutboxStore({
      create: async (docs: Array<Record<string, unknown>>, opts?: { session?: unknown }) => {
        assert.ok(opts?.session, "expected MongoDB transaction session on outbox create");
        const eid = String(docs[0].eventId);
        if (stagedEventIds.has(eid)) {
          throw new Error(`E11000 duplicate key error on eventId: ${eid}`);
        }
        stagedEventIds.add(eid);
        stagedOutbox.push(docs[0]);
        return docs;
      },
    } as never),
    runInTransaction: async (work) => {
      stagedOutbox = [...state.committedOutbox];
      stagedReceipts = new Map(state.committedReceipts);
      stagedEventIds = new Set(committedEventIds);
      const result = await work({ session: { id: "bdd-commit-session" } });
      state.committedOutbox = stagedOutbox;
      state.committedReceipts = stagedReceipts;
      committedEventIds.clear();
      for (const eid of stagedEventIds) committedEventIds.add(eid);
      return result;
    },
  });
  const commitService = new ShortsPublishingService(createDefaultShortsAdapters(), txDeps);

  state.commitResult = (await commitService.publish({
    idempotencyKey: "den118-bdd-commit",
    short: shortInput,
    approval: {
      status: "approved",
      approvedBy: "owner",
      approvedAt: "2026-12-15T01:58:00Z",
      confirmationPhrase: shortsApprovalConfirmationPhrase("short-den118-bdd"),
    },
    platforms: ["x"],
    requestedMode: "dry-run",
  })) as unknown as Record<string, unknown>;

  const restartedCommitService = new ShortsPublishingService(createDefaultShortsAdapters(), txDeps);
  await restartedCommitService.publish({
    idempotencyKey: "den118-bdd-commit-2",
    short: shortInput,
    approval: {
      status: "approved",
      approvedBy: "owner",
      approvedAt: "2026-12-15T01:58:00Z",
      confirmationPhrase: shortsApprovalConfirmationPhrase("short-den118-bdd"),
    },
    platforms: ["x"],
    requestedMode: "dry-run",
  });

  let rbOutbox: Array<Record<string, unknown>> = [];
  const rollbackService = new ShortsPublishingService(
    createDefaultShortsAdapters(),
    createMongoShortsPublishingDeps({
      channelModes: dryRunChannels(),
      idempotency: new MongoShortsPublishIdempotencyStore({
        findOne: (f: { idempotencyKey: string }) => ({
          lean: async () => state.rollbackReceipts.get(f.idempotencyKey) ?? null,
        }),
        create: async () => {
          throw new Error("forced_tx_abort");
        },
      } as never),
      outbox: new MongoShortsOutboxStore({
        create: async (docs: Array<Record<string, unknown>>) => {
          rbOutbox.push(docs[0]);
          return docs;
        },
      } as never),
      runInTransaction: async (work) => {
        rbOutbox = [...state.rollbackOutbox];
        try {
          const result = await work({ session: { id: "bdd-rollback-session" } });
          state.rollbackOutbox = rbOutbox;
          return result;
        } catch (error) {
          rbOutbox = [];
          throw error;
        }
      },
    }),
  );

  try {
    await rollbackService.publish({
      idempotencyKey: "den118-bdd-rollback",
      short: shortInput,
      approval: {
        status: "approved",
        approvedBy: "owner",
        approvedAt: "2026-12-15T01:58:00Z",
        confirmationPhrase: shortsApprovalConfirmationPhrase("short-den118-bdd"),
      },
      platforms: ["x"],
      requestedMode: "dry-run",
    });
  } catch (error) {
    state.rollbackError = error as Error;
  }
});

Then("both records commit atomically or roll back together on failure", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.commitResult, "expected commit result");
  assert.equal(state.committedOutbox.length, 2);
  assert.equal(state.committedReceipts.size, 2);
  assert.notEqual(state.committedOutbox[0]?.eventId, state.committedOutbox[1]?.eventId);
  assert.equal(state.committedOutbox[0]?.topic, "den.shorts.dispatched.v1");
  assert.match(state.rollbackError?.message ?? "", /forced_tx_abort/);
  assert.equal(state.rollbackOutbox.length, 0);
  assert.equal(state.rollbackReceipts.size, 0);
});
