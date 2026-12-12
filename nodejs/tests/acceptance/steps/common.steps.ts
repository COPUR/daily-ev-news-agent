import assert from "node:assert/strict";
import { Given, Then } from "@cucumber/cucumber";
import { fetchWithBddTimeout } from "../support/timeouts.js";
import type { DenAcceptanceWorld } from "../support/world.js";

Given("the {string} acceptance stack is running", async function (this: DenAcceptanceWorld, family: string) {
  assert.equal(family, "DEN");
  const health = await this.api("GET", "/health");
  assert.equal(health.status, 200, `Expected /api/health 200, got ${health.status}`);
  const disco = await fetchWithBddTimeout(
    `${this.baseUrl}/.well-known/openid-configuration`,
    {},
    { scenarioDeadlineMs: this.scenarioDeadlineMs },
  );
  assert.equal(disco.status, 200, `Expected /.well-known/openid-configuration 200, got ${disco.status}`);
});

Then(
  /^the request is (accepted|forbidden|unauthenticated|rejected as a conflict|rejected as invalid)$/,
  async function (this: DenAcceptanceWorld, outcome: string) {
    assert.ok(this.lastStatus !== null, "Expected an HTTP status from previous request");
    if (outcome === "accepted") {
      assert.ok([200, 201, 202].includes(this.lastStatus), `Expected 2xx, got ${this.lastStatus}`);
    } else if (outcome === "forbidden") {
      assert.ok([403, 409].includes(this.lastStatus), `Expected 403/409 refusal, got ${this.lastStatus}`);
    } else if (outcome === "unauthenticated") {
      assert.equal(this.lastStatus, 401);
    } else if (outcome === "rejected as a conflict") {
      assert.equal(this.lastStatus, 409);
    } else {
      assert.ok([400, 422].includes(this.lastStatus), `Expected 400/422, got ${this.lastStatus}`);
    }
  },
);

Then("an event {string} is emitted", async function (this: DenAcceptanceWorld, topic: string) {
  await this.ensureAuthenticated();
  const stepToMatch = topic.startsWith("dedup") ? "dedup" : "ingestion";
  const traceStageOk = Array.isArray((this.latestTrace as any)?.stages)
    && (this.latestTrace as any).stages.some((stage: any) =>
      stage?.id === stepToMatch && (stage?.status === "success" || (Array.isArray(stage?.logs) && stage.logs.length > 0)),
    );
  if (traceStageOk) return;
  if (topic.startsWith("dedup")) {
    const dedupRes = await this.api("GET", "/dedup-engine/runs/latest", undefined, { auth: true });
    if (dedupRes.status === 200 && dedupRes.body?.status === "success") return;
  }
  const logsRes = await this.api("GET", "/system/logs/page?limit=200&offset=0&sortBy=ts&sortDir=desc", undefined, {
    auth: true,
  });
  assert.equal(logsRes.status, 200);
  const items = Array.isArray(logsRes.body?.items) ? logsRes.body.items : [];
  const matched = items.some((row: any) => String(row?.step || "") === stepToMatch);
  assert.ok(matched, `Expected at least one persisted pipeline log for step '${stepToMatch}' (topic '${topic}').`);
});
