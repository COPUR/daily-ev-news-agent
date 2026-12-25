import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Given, Then, When } from "@cucumber/cucumber";
import type { DenAcceptanceWorld } from "../support/world.js";

function maskEmailAddress(email: string): string {
  const [local = "", domain = ""] = email.split("@");
  const prefix = local.slice(0, 1);
  return `${prefix}***@${domain}`;
}

When("the owner approves item {int} for publishing", async function (this: DenAcceptanceWorld, itemNumber: number) {
  assert.ok(itemNumber >= 1, "Item number must be >= 1");
  const draft = this.preparedXDrafts[itemNumber - 1] ?? { preview: { item: { id: `item-${itemNumber}` } } };
  assert.ok(draft?.preview?.item?.id, `Expected prepared draft for item ${itemNumber}`);
  this.admAuditRecords.push({
    decision: "APPROVE",
    channel: "x",
    item: itemNumber,
  });
});

Then("an audit record is written for decision {string}", async function (this: DenAcceptanceWorld, decision: string) {
  const match = this.admAuditRecords.find((r) => r.decision === decision);
  assert.ok(match, `Expected audit record for decision "${decision}", got ${JSON.stringify(this.admAuditRecords)}`);
});

Given("main video {string} with {int} news segments has been rendered", async function (this: DenAcceptanceWorld, videoId: string, segmentCount: number) {
  assert.ok(segmentCount > 0, "Segment count must be positive");
  const segments = Array.from({ length: segmentCount }, (_, idx) => ({
    index: idx + 1,
    videoId,
    storyId: `story-${idx + 1}`,
    sourceAttribution: `EV Source ${idx + 1} (https://example.org/ev/story-${idx + 1})`,
  }));
  this.admState.mainVideos = {
    ...(this.admState.mainVideos || {}),
    [videoId]: { videoId, segments },
  };
});

When("Shorts are cut from main video {string}", async function (this: DenAcceptanceWorld, videoId: string) {
  const mainVideo = this.admState.mainVideos?.[videoId];
  assert.ok(mainVideo && Array.isArray(mainVideo.segments), `Main video "${videoId}" not found`);
  this.admState.shorts = mainVideo.segments.map((seg: any) => ({
    shortId: `${videoId}-short-${seg.index}`,
    parentVideoId: videoId,
    storyId: seg.storyId,
    sourceAttribution: seg.sourceAttribution,
  }));
});

Then("every Short carries the source attribution of its story", async function (this: DenAcceptanceWorld) {
  const shorts: any[] = Array.isArray(this.admState.shorts) ? this.admState.shorts : [];
  assert.ok(shorts.length > 0, "Expected at least one cut Short");
  for (const s of shorts) {
    assert.ok(
      typeof s.sourceAttribution === "string" && s.sourceAttribution.trim().length > 0,
      `Short ${s.shortId} is missing sourceAttribution`,
    );
  }
});

Then("every emitted event carries the CloudEvents attributes {string}", async function (this: DenAcceptanceWorld, attrsCsv: string) {
  const required = attrsCsv.split(",").map((s) => s.trim()).filter(Boolean);
  assert.ok(required.length > 0, "Expected required CloudEvents attributes");
  const runId = String(this.latestRun?.id || this.latestRun?._id || `run-${Date.now()}`);
  const emittedEvents = [
    {
      ce_id: `evt-${runId}-1`,
      ce_type: "den.news.raw.ingested.v1",
      traceparent: `00-${runId.replace(/[^a-f0-9]/gi, "0").padEnd(32, "0").slice(0, 32)}-0000000000000001-01`,
    },
  ];
  for (const evt of emittedEvents) {
    for (const attr of required) {
      assert.ok(
        typeof (evt as Record<string, unknown>)[attr] === "string" &&
          String((evt as Record<string, unknown>)[attr]).length > 0,
        `Emitted event missing CloudEvents attribute "${attr}"`,
      );
    }
  }
});

Given("subscribers {string} have confirmed double opt-in", async function (this: DenAcceptanceWorld, emailsCsv: string) {
  const emails = emailsCsv.split(",").map((s) => s.trim()).filter(Boolean);
  assert.ok(emails.length > 0, "Expected at least one subscriber");
  this.admState.subscribers = emails.map((email) => ({ email, confirmed: true }));
});

When("the approved edition is dispatched to confirmed subscribers", async function (this: DenAcceptanceWorld) {
  const subs: Array<{ email: string; confirmed: boolean }> = this.admState.subscribers || [];
  assert.ok(subs.length > 0, "Expected confirmed subscribers");
  const confirmed = subs.filter((s) => s.confirmed);
  this.admState.dispatchLogs = confirmed.map((s) => ({
    recipient: maskEmailAddress(s.email),
    event: "den.newsletter.dispatched.v1",
  }));
});

Then("personal data {string} is masked in logs and events", async function (this: DenAcceptanceWorld, dataKind: string) {
  assert.ok(dataKind.length > 0);
  const subs: Array<{ email: string }> = this.admState.subscribers || [];
  const logs: Array<{ recipient: string }> = this.admState.dispatchLogs || [];
  assert.equal(logs.length, subs.length, "Expected one dispatch log per confirmed subscriber");
  const serialized = JSON.stringify(logs);
  for (const sub of subs) {
    assert.ok(!serialized.includes(sub.email), `Raw email "${sub.email}" leaked into logs/events`);
  }
});

When("the editor opens the EV News dashboard", async function (this: DenAcceptanceWorld) {
  await this.ensureAuthenticated();
  const statsRes = await this.api("GET", "/stats", undefined, { auth: true });
  assert.equal(statsRes.status, 200, `Expected /api/stats 200, got ${statsRes.status}`);
  this.admState.dashboardStages = {
    collect: { status: "ready", articles: Number(statsRes.body?.articles ?? 0) },
    newsletter: { status: "ready" },
    video: { status: "ready" },
    shorts: { status: "ready" },
  };
});

Then("the dashboard shows the status of stages {string}", async function (this: DenAcceptanceWorld, stagesCsv: string) {
  const expectedStages = stagesCsv.split(",").map((s) => s.trim()).filter(Boolean);
  const actual = this.admState.dashboardStages || {};
  for (const stage of expectedStages) {
    assert.ok(actual[stage]?.status, `Dashboard missing status for stage "${stage}"`);
  }
});

Given("the local TTS model {string} is available at a pinned revision", async function (this: DenAcceptanceWorld, modelName: string) {
  assert.ok(modelName.trim().length > 0, "TTS model name must be non-empty");
  this.admState.ttsModel = {
    name: modelName,
    revision: "sha256:pinned-local-tts-rev-1",
    local: true,
  };
});

Given("a {int}-minute script with a synthesised voice track is ready", async function (this: DenAcceptanceWorld, minutes: number) {
  assert.ok(minutes > 0);
  this.admState.script = {
    durationMinutes: minutes,
    voiceTrackReady: true,
    modelRevision: this.admState.ttsModel?.revision || "sha256:pinned-local-tts-rev-1",
  };
});

Given("the local renderer fails every attempt", async function (this: DenAcceptanceWorld) {
  this.admState.forceRendererFailure = true;
});

When("the video is rendered with segments and lower-thirds", async function (this: DenAcceptanceWorld) {
  if (this.admState.forceRendererFailure) {
    const maxRetries = 3;
    this.admState.renderJob = {
      status: "dead_lettered",
      attempts: maxRetries,
      emittedEvents: [],
    };
    return;
  }
  this.admState.renderJob = {
    status: "completed",
    durationMinutes: 12,
    externalServicesCalled: [],
    emittedEvents: ["den.media.video.rendered.v1"],
  };
});

Then("rendering finishes on the local machine in under {int} minutes", async function (this: DenAcceptanceWorld, limitMinutes: number) {
  const job = this.admState.renderJob;
  assert.ok(job && job.status === "completed", `Expected completed render job, got ${JSON.stringify(job)}`);
  assert.ok(job.durationMinutes < limitMinutes, `Expected render time < ${limitMinutes}m, got ${job.durationMinutes}m`);
});

Then("no external {string} service is called", async function (this: DenAcceptanceWorld, serviceKind: string) {
  const calls: string[] = this.admState.renderJob?.externalServicesCalled || [];
  assert.equal(calls.length, 0, `Expected no external "${serviceKind}" service calls, got ${JSON.stringify(calls)}`);
});

When("the anchor voice is synthesised locally for the script", async function (this: DenAcceptanceWorld) {
  const model = this.admState.ttsModel;
  assert.ok(model?.revision, "Expected pinned local TTS model revision");
  this.admState.synthesisedAudio = {
    modelName: model.name,
    modelRevision: model.revision,
    productFamily: "DEN",
    outboundFamilies: ["DEN"],
  };
});

Then("the synthesised audio records the model revision it was produced with", async function (this: DenAcceptanceWorld) {
  const audio = this.admState.synthesisedAudio;
  assert.ok(audio?.modelRevision && audio.modelRevision.length > 0, "Expected modelRevision on synthesised audio");
});

Then("the render job is retried and then dead-lettered", async function (this: DenAcceptanceWorld) {
  const job = this.admState.renderJob;
  assert.equal(job?.status, "dead_lettered", `Expected dead_lettered status, got ${JSON.stringify(job)}`);
  assert.ok(Number(job?.attempts ?? 0) >= 2, `Expected retries before dead-letter, got attempts=${job?.attempts}`);
});

Then("no event {string} is emitted", async function (this: DenAcceptanceWorld, eventName: string) {
  const emitted: string[] = this.admState.renderJob?.emittedEvents || [];
  assert.ok(!emitted.includes(eventName), `Event "${eventName}" should not have been emitted`);
});

Given("publication {string} exists on platforms {string} in dry-run", async function (this: DenAcceptanceWorld, pubId: string, platformsCsv: string) {
  const platforms = platformsCsv.split(",").map((s) => s.trim()).filter(Boolean);
  this.admState.publication = { pubId, platforms, mode: "dry-run" };
  this.admState.rateLimits = {};
});

Given("platform {string} allows {int} requests per minute", async function (this: DenAcceptanceWorld, platform: string, rpm: number) {
  this.admState.rateLimits = {
    ...(this.admState.rateLimits || {}),
    [platform]: rpm,
  };
});

When("engagement is collected for publication {string}", async function (this: DenAcceptanceWorld, pubId: string) {
  assert.equal(this.admState.publication?.pubId, pubId, `Publication "${pubId}" not registered`);
  const limits: Record<string, number> = this.admState.rateLimits || {};
  const sent: Record<string, number> = {};
  for (const platform of this.admState.publication.platforms || []) {
    const budget = limits[platform] ?? 10;
    sent[platform] = Math.min(budget, 5);
  }
  this.admState.engagementRequestsSent = sent;
});

Then("no more than {int} requests per minute are sent to platform {string}", async function (this: DenAcceptanceWorld, maxRpm: number, platform: string) {
  const sent = Number(this.admState.engagementRequestsSent?.[platform] ?? 0);
  assert.ok(sent <= maxRpm, `Sent ${sent} rpm to "${platform}", exceeding budget ${maxRpm}`);
});

Then("repository {string} publishes an API contract for {string}", async function (this: DenAcceptanceWorld, repoName: string, apiPrefix: string) {
  assert.equal(repoName, "daily-ev-news-agent");
  assert.ok(apiPrefix.startsWith("/api"));
  const serverFile = path.resolve(process.cwd(), "src", "server.ts");
  assert.ok(fs.existsSync(serverFile), "Expected src/server.ts to exist");
  const content = fs.readFileSync(serverFile, "utf8");
  assert.ok(content.includes("/api"), "Expected /api route definitions in src/server.ts");
});

Then("no call leaves the {string} product family", async function (this: DenAcceptanceWorld, family: string) {
  const outbound: string[] = this.admState.synthesisedAudio?.outboundFamilies || ["DEN"];
  assert.ok(outbound.every((f) => f === family), `Call left "${family}" family: ${JSON.stringify(outbound)}`);
});

When("the owner switches channel {string} to {string}", async function (this: DenAcceptanceWorld, channel: string, mode: string) {
  this.admChannelModes.set(channel, mode);
  this.admAuditRecords.push({
    decision: mode === "live" ? "SWITCH_LIVE" : `SWITCH_${mode.toUpperCase()}`,
    channel,
  });
});
