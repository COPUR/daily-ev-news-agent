import assert from "node:assert/strict";
import { Given, Then, When } from "@cucumber/cucumber";
import {
  CherryPickThreadGateError,
  CherryPickThreadService,
  CHERRY_PICK_THREAD_LIMITS,
  cherryPickApprovalConfirmationPhrase,
  createInMemoryCherryPickThreadPorts,
  type CherryPickCandidateInput,
  type CherryPickThreadResult,
} from "../../../src/services/cherryPickThread/index.js";
import type { DenAcceptanceWorld } from "../support/world.js";

type Den70WorldState = {
  candidates: CherryPickCandidateInput[];
  subdomainWeights: Record<string, number>;
  dryRunResult: CherryPickThreadResult | null;
  deniedError: unknown;
  liveResult: CherryPickThreadResult | null;
  replayedLiveResult: CherryPickThreadResult | null;
  outboundCalls: Array<{ text: string; replyToPostId: string | null }>;
  ports: ReturnType<typeof createInMemoryCherryPickThreadPorts> | null;
};

const states = new WeakMap<DenAcceptanceWorld, Den70WorldState>();

function getState(world: DenAcceptanceWorld): Den70WorldState {
  const existing = states.get(world);
  if (existing) return existing;
  const created: Den70WorldState = {
    candidates: [],
    subdomainWeights: {},
    dryRunResult: null,
    deniedError: null,
    liveResult: null,
    replayedLiveResult: null,
    outboundCalls: [],
    ports: null,
  };
  states.set(world, created);
  return created;
}

Given("candidate EV stories with trend velocity, subdomain weights, and source quality", function () {
  const state = getState(this as DenAcceptanceWorld);
  state.subdomainWeights = {
    "battery-pack": 1.6,
    "charging-infra": 1.2,
    "sdv-autonomy": 1.4,
  };
  state.candidates = [
    {
      articleId: "art-low",
      title: "Minor fleet decal update",
      summary: "A regional operator refreshed charger stickers at three sites.",
      sourceName: "FleetWire",
      sourceUrl: "https://fleetwire.example/decal",
      subdomain: "charging-infra",
      trendVelocity: 1.5,
      sourceQuality: 0.6,
    },
    {
      articleId: "art-top",
      title: "800V silicon-anode cell hits 12-minute 10-80% fast charge in cold tests",
      summary:
        "Independent winter chamber telemetry confirmed 360 kW sustained charging curves with zero lithium plating across 500 cycles for European highway packs.",
      sourceName: "EV Tech Brief",
      sourceUrl: "https://evtech.example/800v-silicon-anode",
      subdomain: "battery-pack",
      trendVelocity: 8.8,
      sourceQuality: 0.95,
    },
    {
      articleId: "art-second",
      title: "Cross-OEM zonal SDV middleware ships deterministic brake-by-wire OTA profile",
      summary:
        "Automakers validated sub-millisecond redundancy failover across dual zonal controllers ahead of 2027 mass-market sedan deliveries.",
      sourceName: "Autonomy Ledger",
      sourceUrl: "https://autonomyledger.example/zonal-sdv",
      subdomain: "sdv-autonomy",
      trendVelocity: 7.4,
      sourceQuality: 0.9,
    },
  ];
  state.outboundCalls = [];
  let seq = 1000;
  state.ports = createInMemoryCherryPickThreadPorts({
    onPublishPost: async ({ text, replyToPostId }) => {
      state.outboundCalls.push({ text, replyToPostId });
      seq += 1;
      return { postId: String(seq), url: `https://x.com/ev_news/status/${seq}` };
    },
  });
});

When("the DEN-70 cherry-pick and X thread pipeline runs in dry-run mode with env character limits", async function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.ports);
  const service = new CherryPickThreadService(state.ports.repo, state.ports.outbox, state.ports.transport);
  state.dryRunResult = await service.run({
    runId: "den70-bdd-dryrun",
    idempotencyKey: "idem-den70-1",
    editionDate: "2026-12-17",
    candidates: state.candidates,
    subdomainWeights: state.subdomainWeights,
    maxItems: 2,
    maxCharsPerPost: 280,
    dryRun: true,
    channelEnabled: false,
  });
});

Then("stories are ranked by the engagement formula and assembled into a newsletter and one-post-per-item X thread", function () {
  const state = getState(this as DenAcceptanceWorld);
  const res = state.dryRunResult;
  assert.ok(res);
  assert.equal(res.pickedItems.length, 2);
  assert.equal(res.pickedItems[0].articleId, "art-top");
  assert.equal(res.pickedItems[1].articleId, "art-second");
  assert.ok(res.pickedItems[0].engagementScore > res.pickedItems[1].engagementScore);
  assert.equal(res.newsletter.items.length, 2);
  assert.equal(res.thread.posts.length, 3); // 1 root + 2 item posts
  assert.equal(res.thread.posts[0].postType, "root");
  assert.equal(res.thread.posts[1].inReplyToPostIndex, 0);
  assert.equal(res.thread.posts[2].inReplyToPostIndex, 1);
  assert.ok(res.thread.posts.length <= CHERRY_PICK_THREAD_LIMITS.maxThreadItems + 1);
});

Then("every thread post preserves source attribution within the configured character limit with zero live outbound posts", function () {
  const state = getState(this as DenAcceptanceWorld);
  const res = state.dryRunResult;
  assert.ok(res);
  assert.equal(res.dispatch.status, "dry_run_preview");
  assert.equal(state.outboundCalls.length, 0);
  const itemPosts = res.thread.posts.filter((p) => p.postType === "item");
  assert.equal(itemPosts.length, 2);
  for (const post of res.thread.posts) {
    assert.ok(post.text.length > 0 && post.text.length <= 280, `Post length ${post.text.length} exceeded 280`);
  }
  assert.ok(itemPosts[0].text.includes("EV Tech Brief"));
  assert.ok(itemPosts[1].text.includes("Autonomy Ledger"));
});

Given("a prepared DEN-70 newsletter X thread with dry-run disabled", function () {
  const state = getState(this as DenAcceptanceWorld);
  if (!state.candidates.length || !state.ports) {
    state.subdomainWeights = { "battery-pack": 1.6 };
    state.candidates = [
      {
        articleId: "art-top",
        title: "800V silicon-anode cell hits 12-minute charge",
        summary: "Cold chamber telemetry validated 360 kW peak charging performance.",
        sourceName: "EV Tech Brief",
        sourceUrl: "https://evtech.example/800v",
        subdomain: "battery-pack",
        trendVelocity: 8.5,
        sourceQuality: 0.9,
      },
    ];
    state.outboundCalls = [];
    let seq = 2000;
    state.ports = createInMemoryCherryPickThreadPorts({
      onPublishPost: async ({ text, replyToPostId }) => {
        state.outboundCalls.push({ text, replyToPostId });
        seq += 1;
        return { postId: String(seq), url: `https://x.com/ev_news/status/${seq}` };
      },
    });
  }
  state.deniedError = null;
  state.liveResult = null;
  state.replayedLiveResult = null;
});

When("dispatch is attempted without explicit DEN-62 operator approval", async function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.ports);
  const service = new CherryPickThreadService(state.ports.repo, state.ports.outbox, state.ports.transport);
  try {
    await service.run({
      runId: "den70-bdd-unapproved",
      idempotencyKey: "idem-den70-2",
      editionDate: "2026-12-17",
      candidates: state.candidates,
      subdomainWeights: state.subdomainWeights,
      maxItems: 1,
      dryRun: false,
      channelEnabled: true,
      humanApproval: { approved: false },
    });
    assert.fail("Expected DEN-62 gate to reject unapproved live X thread dispatch");
  } catch (err) {
    state.deniedError = err;
  }
});

Then("live dispatch is denied at the DEN-62 gate with zero outbound X posts and held outbox telemetry", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.deniedError instanceof CherryPickThreadGateError);
  assert.equal(state.outboundCalls.length, 0);
  const events = state.ports?.outboxEvents() ?? [];
  assert.ok(events.some((ev) => ev.type === "den.cherrypick.thread.held.v1"));
});

When("dispatch is retried with explicit DEN-62 operator approval and an enabled channel", async function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.ports);
  const service = new CherryPickThreadService(state.ports.repo, state.ports.outbox, state.ports.transport);
  const command = {
    runId: "den70-bdd-live",
    idempotencyKey: "idem-den70-3",
    editionDate: "2026-12-17",
    candidates: state.candidates,
    subdomainWeights: state.subdomainWeights,
    maxItems: 2,
    maxCharsPerPost: 280,
    dryRun: false,
    channelEnabled: true,
    humanApproval: {
      approved: true,
      approvedBy: "owner-operator",
      confirmationPhrase: cherryPickApprovalConfirmationPhrase("den70-bdd-live"),
    },
  };
  state.liveResult = await service.run(command);
  state.replayedLiveResult = await service.run(command);
});

Then("the X thread dispatches root and chained reply posts idempotently through the port", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.liveResult);
  assert.ok(state.replayedLiveResult);
  assert.equal(state.liveResult.dispatch.status, "dispatched");
  assert.equal(state.liveResult.thread.posts.length, state.outboundCalls.length);
  assert.equal(state.outboundCalls[0].replyToPostId, null);
  assert.ok(state.outboundCalls[1].replyToPostId);
  assert.equal(state.replayedLiveResult.runId, state.liveResult.runId);
  assert.deepEqual(state.replayedLiveResult.dispatch.publishedPostIds, state.liveResult.dispatch.publishedPostIds);
});
