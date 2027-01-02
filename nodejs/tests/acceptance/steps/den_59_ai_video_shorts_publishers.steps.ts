import assert from "node:assert/strict";
import { Given, Then, When } from "@cucumber/cucumber";
import { ChannelModeService } from "../../../src/services/channels/service.js";
import type { ChannelConfigRecord, ChannelModeRepositoryPort, ChannelPlatform } from "../../../src/services/channels/ports.js";
import {
  InMemoryShortsIdempotencyStore,
  InMemoryShortsOutbox,
  SHORTS_PLATFORMS,
  ShortsPublishingService,
  createDefaultShortsAdapters,
  shortsApprovalConfirmationPhrase,
} from "../../../src/services/shortsPublishing/index.js";
import type { DenAcceptanceWorld } from "../support/world.js";

type Den59State = {
  shortInput: Record<string, unknown> | null;
  adapterCalls: number;
  gateError: Error | null;
  firstResult: Record<string, unknown> | null;
  secondResult: Record<string, unknown> | null;
  outboxCount: number;
  outboxHeaders: Record<string, unknown> | null;
};

const states = new WeakMap<DenAcceptanceWorld, Den59State>();

function getState(world: DenAcceptanceWorld): Den59State {
  const existing = states.get(world);
  if (existing) return existing;
  const created: Den59State = {
    shortInput: null,
    adapterCalls: 0,
    gateError: null,
    firstResult: null,
    secondResult: null,
    outboxCount: 0,
    outboxHeaders: null,
  };
  states.set(world, created);
  return created;
}

function emptyRepo(): ChannelModeRepositoryPort {
  const configs = new Map<ChannelPlatform, ChannelConfigRecord>();
  return {
    async listConfigs() {
      return [...configs.values()];
    },
    async getConfig(platform) {
      return configs.get(platform) ?? null;
    },
    async switchModeWithAudit() {
      throw new Error("not used in BDD test");
    },
  };
}

Given("a validated vertical 9:16 EV news short package with hook, captions, and hashtags", function () {
  const state = getState(this as DenAcceptanceWorld);
  state.shortInput = {
    shortId: "short-bdd-59",
    sourceRunId: "mpr_bdd_59",
    articleId: "art_bdd_59",
    sourceUrl: "https://example.org/ev-bdd-59",
    mediaPath: "renders/bdd-59.mp4",
    aspectRatio: "9:16",
    width: 1080,
    height: 1920,
    durationSeconds: 36,
    hook: "Avrupa batarya pasaportu zorunluluğu yaklaşıyor",
    captions: [{ startS: 0, endS: 4, text: "Batarya pasaportu geliyor." }],
    hashtags: ["#BataryaPasaportu", "#EVHaber"],
  };
});

When("dispatch is attempted without explicit human approval", async function () {
  const state = getState(this as DenAcceptanceWorld);
  const base = createDefaultShortsAdapters();
  const counted = Object.fromEntries(
    SHORTS_PLATFORMS.map((p) => [
      p,
      {
        ...base[p],
        async publish(arg: Parameters<(typeof base)[typeof p]["publish"]>[0]) {
          state.adapterCalls += 1;
          return base[p].publish(arg);
        },
      },
    ]),
  ) as typeof base;
  const service = new ShortsPublishingService(counted, {
    channelModes: new ChannelModeService(emptyRepo(), { liveEnabled: () => false }),
    idempotency: new InMemoryShortsIdempotencyStore(),
    outbox: new InMemoryShortsOutbox(),
  });
  try {
    await service.publish({
      idempotencyKey: "bdd-59-0",
      short: state.shortInput as never,
      approval: {
        status: "pending_approval",
        approvedBy: null,
        approvedAt: null,
        confirmationPhrase: null,
      },
    });
  } catch (err) {
    state.gateError = err as Error;
  }
});

Then("dispatch is rejected fail-closed and zero platform adapters are called", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.gateError);
  assert.match(state.gateError.message, /approval/i);
  assert.equal(state.adapterCalls, 0);
});

Given("the channels default to dry-run and the owner approves the short package", function () {
  const state = getState(this as DenAcceptanceWorld);
  state.shortInput = {
    shortId: "short-bdd-59-ok",
    sourceRunId: "mpr_bdd_59_ok",
    articleId: "art_bdd_59_ok",
    sourceUrl: "https://example.org/ev-bdd-59-ok",
    mediaPath: "renders/bdd-59-ok.mp4",
    aspectRatio: "9:16",
    width: 1080,
    height: 1920,
    durationSeconds: 35,
    hook: "Hızlı şarj ağı yüzde otuz büyüdü",
    captions: [{ startS: 0, endS: 5, text: "Hızlı şarj ağı yüzde otuz büyüdü." }],
    hashtags: ["#HızlıŞarj", "#EVHaber"],
  };
  state.adapterCalls = 0;
});

When("Shorts dispatch runs twice with the same idempotencyKey", async function () {
  const state = getState(this as DenAcceptanceWorld);
  const base = createDefaultShortsAdapters();
  const counted = Object.fromEntries(
    SHORTS_PLATFORMS.map((p) => [
      p,
      {
        ...base[p],
        async publish(arg: Parameters<(typeof base)[typeof p]["publish"]>[0]) {
          state.adapterCalls += 1;
          return base[p].publish(arg);
        },
      },
    ]),
  ) as typeof base;
  const outbox = new InMemoryShortsOutbox();
  const service = new ShortsPublishingService(counted, {
    channelModes: new ChannelModeService(emptyRepo(), { liveEnabled: () => false }),
    idempotency: new InMemoryShortsIdempotencyStore(),
    outbox,
  });
  const cmd = {
    idempotencyKey: "bdd-idem-59",
    short: state.shortInput as never,
    approval: {
      status: "approved" as const,
      approvedBy: "owner",
      approvedAt: "2026-12-13T01:05:00Z",
      confirmationPhrase: shortsApprovalConfirmationPhrase("short-bdd-59-ok"),
    },
  };
  state.firstResult = (await service.publish(cmd)) as unknown as Record<string, unknown>;
  state.secondResult = (await service.publish(cmd)) as unknown as Record<string, unknown>;
  state.outboxCount = outbox.list().length;
  state.outboxHeaders = (outbox.list()[0]?.headers ?? null) as Record<string, unknown> | null;
});

Then("all four platform adapters record dry-run receipts once", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.equal(state.adapterCalls, 4);
  assert.equal(state.firstResult?.deduplicated, false);
  assert.equal(state.secondResult?.deduplicated, true);
});

Then("one CloudEvents outbox event is recorded for den.shorts.dispatched.v1", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.equal(state.outboxCount, 1);
  assert.equal(state.outboxHeaders?.ce_specversion, "1.0");
  assert.equal(state.outboxHeaders?.ce_type, "den.shorts.dispatched.v1");
});
