import assert from "node:assert/strict";
import { Given, Then, When } from "@cucumber/cucumber";
import {
  buildCanonicalGateG0Input,
  buildCanonicalEpdkPilotDataset,
  evaluateGateG0,
  executeReadOnlyEpdkPilot,
  GateG0ValidationError,
  type GateG0EvaluationInput,
  type GateG0EvaluationResult,
  type ReadOnlyEpdkPilotResponse,
} from "../../../src/services/awsServerlessGate/index.js";
import type { DenAcceptanceWorld } from "../support/world.js";

type Den28State = {
  input: GateG0EvaluationInput | null;
  firstResult: GateG0EvaluationResult | null;
  secondResult: GateG0EvaluationResult | null;
  pilotResponse: ReadOnlyEpdkPilotResponse | null;
  rejectedErrors: string[];
};

const states = new WeakMap<DenAcceptanceWorld, Den28State>();

function getState(world: DenAcceptanceWorld): Den28State {
  const existing = states.get(world);
  if (existing) return existing;
  const created: Den28State = {
    input: null,
    firstResult: null,
    secondResult: null,
    pilotResponse: null,
    rejectedErrors: [],
  };
  states.set(world, created);
  return created;
}

Given("the canonical Gate G0 evidence baseline and read-only EPDK pilot dataset are loaded", function () {
  const state = getState(this as DenAcceptanceWorld);
  state.input = buildCanonicalGateG0Input();
});

When("the Gate G0 feasibility evaluator and read-only pilot execute", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.input);
  state.firstResult = evaluateGateG0(state.input);
  state.pilotResponse = executeReadOnlyEpdkPilot(
    { cityCode: "34", limit: 10 },
    buildCanonicalEpdkPilotDataset(),
  );
});

Then("all seven Gate G0 pillars pass verification with Node\\/MongoDB as the sole business authority", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.firstResult);
  assert.equal(state.firstResult.soleAuthority, "node-mongodb");
  assert.equal(state.firstResult.capabilityDisposition.coveragePct, 100);
  assert.equal(state.firstResult.dddOwnership.dualWriterCount, 0);
  assert.equal(state.firstResult.restoreRollback.passed, true);
  assert.equal(state.firstResult.costModel.leanHttpDemoSubtotalUsd, 0.12167);
  assert.ok(state.firstResult.computeComparison.recommendedCandidate.length > 0);
  assert.equal(state.firstResult.decision, "conditional_hold_pending_aws_sandbox");
});

Then("the read-only EPDK pilot returns integer minor-unit tariffs without mutating authority", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.pilotResponse);
  assert.equal(state.pilotResponse.status, "ok");
  assert.equal(state.pilotResponse.authorityMode, "non_authoritative_shadow_read");
  assert.ok(state.pilotResponse.stations.length > 0);
  for (const station of state.pilotResponse.stations) {
    assert.equal(Number.isInteger(station.acTariffMinorUnits), true);
    assert.equal(Number.isInteger(station.dcTariffMinorUnits), true);
    assert.equal(station.currency, "TRY");
  }
});

Given("a Gate G0 submission with an omitted route disposition, a dual-writer context, or unproven rollback fencing", function () {
  const state = getState(this as DenAcceptanceWorld);
  const base = buildCanonicalGateG0Input();
  state.input = {
    ...base,
    capabilityEntries: base.capabilityEntries.slice(1),
    dddOwnership: base.dddOwnership.map((entry, idx) =>
      idx === 0 ? { ...entry, activeWriters: ["node-mongodb", "aws-dynamodb"] } : entry,
    ),
    restoreRollback: {
      ...base.restoreRollback,
      writerFencingProven: false,
    },
  };
});

When("the Gate G0 feasibility evaluator validates that submission", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.input);
  state.rejectedErrors = [];
  state.firstResult = null;
  try {
    state.firstResult = evaluateGateG0(state.input);
  } catch (error) {
    if (error instanceof GateG0ValidationError) {
      state.rejectedErrors = error.violations;
      return;
    }
    throw error;
  }
});

Then("it is rejected with explicit validation errors and no decision artifact is emitted", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.equal(state.firstResult, null);
  assert.ok(state.rejectedErrors.length >= 3);
  assert.ok(state.rejectedErrors.some((msg) => msg.includes("omitted")));
  assert.ok(state.rejectedErrors.some((msg) => msg.includes("dual_writer")));
  assert.ok(state.rejectedErrors.some((msg) => msg.includes("fencing")));
});

Given("the canonical Gate G0 evidence baseline is evaluated once", function () {
  const state = getState(this as DenAcceptanceWorld);
  state.input = buildCanonicalGateG0Input();
  state.firstResult = evaluateGateG0(state.input);
});

When("the same Gate G0 evaluation runs a second time", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.input);
  state.secondResult = evaluateGateG0(state.input);
});

Then("the resulting decision, metrics, and SHA-256 evidence digest are identical with no duplicate artifacts", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.firstResult);
  assert.ok(state.secondResult);
  assert.equal(state.firstResult.evidenceDigestSha256, state.secondResult.evidenceDigestSha256);
  assert.deepEqual(state.firstResult, state.secondResult);
});
