import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Given, Then, When } from "@cucumber/cucumber";
import type { DenAcceptanceWorld } from "../support/world.js";
import { NEWS_SOURCE_CATALOG } from "../../../src/services/newsSources/catalog.js";
import { classifyTopic } from "../../../src/services/extraction.js";
import * as taxonomy from "../../../src/services/taxonomy.js";
import {
  SIGNAL_CALIBRATION_BASELINE_OVERRIDES,
  evaluateSignalCalibrationFixtures,
  validateAndCalibrateSourceSignalConfig,
  type SignalCalibrationEvaluationReport,
  type SignalCalibrationFixtureSet,
} from "../../../src/services/signalCalibration.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_PATH = path.resolve(__dirname, "..", "..", "fixtures", "signals", "calibrationFixtures.v1.json");

type Den13WorldState = {
  fixtures: SignalCalibrationFixtureSet | null;
  baselineReport: SignalCalibrationEvaluationReport | null;
  calibratedReport: SignalCalibrationEvaluationReport | null;
  invalidInputs: Array<{ label: string; config: unknown }>;
  mutableSourceRegistry: Map<string, Record<string, unknown>>;
  rejectionErrors: Array<{ label: string; code: string; message: string }>;
  idempotentCatalogSnapshotBefore: string;
  idempotentFirstRun: { report: SignalCalibrationEvaluationReport; calibratedConfigs: Record<string, unknown> } | null;
  idempotentSecondRun: { report: SignalCalibrationEvaluationReport; calibratedConfigs: Record<string, unknown> } | null;
  appliedWriteCount: number;
};

const states = new WeakMap<DenAcceptanceWorld, Den13WorldState>();

function getState(world: DenAcceptanceWorld): Den13WorldState {
  const existing = states.get(world);
  if (existing) return existing;
  const created: Den13WorldState = {
    fixtures: null,
    baselineReport: null,
    calibratedReport: null,
    invalidInputs: [],
    mutableSourceRegistry: new Map(),
    rejectionErrors: [],
    idempotentCatalogSnapshotBefore: "",
    idempotentFirstRun: null,
    idempotentSecondRun: null,
    appliedWriteCount: 0,
  };
  states.set(world, created);
  return created;
}

function loadFixtures(): SignalCalibrationFixtureSet {
  return JSON.parse(fs.readFileSync(FIXTURE_PATH, "utf8")) as SignalCalibrationFixtureSet;
}

Given(/^the repository COPUR\/daily-ev-news-agent at main$/, function () {
  const state = getState(this as DenAcceptanceWorld);
  state.fixtures = loadFixtures();
  assert.equal(state.fixtures.version, 1);
  assert.ok(state.fixtures.cases.length >= 16);
  assert.ok(NEWS_SOURCE_CATALOG.length >= 30);
});

When(
  'the change for "[LOG-REL-002] Calibrate source-specific signal thresholds and term packs" is applied',
  function () {
    const state = getState(this as DenAcceptanceWorld);
    assert.ok(state.fixtures, "Calibration fixtures must be loaded");

    // Measure pre-calibration baseline (legacy uncalibrated source configs & keywords) against the same fixture corpus
    state.baselineReport = evaluateSignalCalibrationFixtures({
      fixtures: state.fixtures,
      catalog: NEWS_SOURCE_CATALOG,
      useBaselineOverrides: true,
      baselineOverrides: SIGNAL_CALIBRATION_BASELINE_OVERRIDES,
      classifyTopicFn: classifyTopic,
    });

    // Measure calibrated source-specific thresholds and term packs
    state.calibratedReport = evaluateSignalCalibrationFixtures({
      fixtures: state.fixtures,
      catalog: NEWS_SOURCE_CATALOG,
      useBaselineOverrides: false,
      classifyTopicFn: classifyTopic,
    });
  },
);

Then("the acceptance checks for DEN-13 pass and a pull request to main is opened", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.baselineReport, "Baseline calibration report missing");
  assert.ok(state.calibratedReport, "Calibrated report missing");

  // Definition of done (LOG-REL-002): False-negative rate improves without reducing topic precision in fixtures
  assert.ok(
    state.calibratedReport.falseNegativeRate < state.baselineReport.falseNegativeRate,
    `Expected calibrated FNR (${state.calibratedReport.falseNegativeRate}) < baseline FNR (${state.baselineReport.falseNegativeRate})`,
  );
  assert.equal(state.calibratedReport.falseNegatives, 0, "Expected zero false negatives on calibrated EV/AI signal fixtures");
  assert.equal(state.calibratedReport.falsePositives, 0, "Expected zero false positives on noise fixtures");
  assert.ok(
    state.calibratedReport.topicPrecision >= state.baselineReport.topicPrecision,
    `Expected calibrated topic precision (${state.calibratedReport.topicPrecision}) >= baseline (${state.baselineReport.topicPrecision})`,
  );
  assert.equal(state.calibratedReport.topicPrecision, 1, "Expected 100% topic precision on accepted fixtures");

  // Verify taxonomy exposes calibrated EV/Battery/Charging/SDV packs alongside 2026 AI/AV packs
  const groupIds = taxonomy.listTrendPacks().flatMap((g) => g.packs.map((p) => p.id));
  assert.ok(groupIds.includes("ev_battery_cell_chemistry"));
  assert.ok(groupIds.includes("ev_megawatt_charging_grid"));
  assert.ok(groupIds.includes("sdv_zonal_ota_software"));
});

Given(
  'an input that violates the rules of "[LOG-REL-002] Calibrate source-specific signal thresholds and term packs"',
  function () {
    const state = getState(this as DenAcceptanceWorld);
    state.mutableSourceRegistry = new Map([
      [
        "NotATeslaApp",
        structuredClone(
          (NEWS_SOURCE_CATALOG.find((s) => s.name === "NotATeslaApp")?.config ?? {}) as Record<string, unknown>,
        ),
      ],
    ]);
    state.invalidInputs = [
      {
        label: "unknown_term_pack",
        config: { termPacks: ["non_existent_signal_pack_v99"], minSignalScore: 2.0 },
      },
      {
        label: "negative_threshold",
        config: { termPacks: ["tesla_actually_smart_summon"], minSignalScore: -1.5 },
      },
      {
        label: "above_ceiling_threshold",
        config: { termPacks: ["tesla_actually_smart_summon"], minSignalScore: 99 },
      },
      {
        label: "overlapping_include_exclude_keyword",
        config: {
          includeKeywords: ["fsd", "cybercab"],
          excludeKeywords: ["CYBERCAB", "giveaway"],
          termPacks: ["tesla_supervised_vs_unsupervised_l4"],
          minSignalScore: 1.5,
        },
      },
    ];
    state.rejectionErrors = [];
  },
);

When("the change handles that input", function () {
  const state = getState(this as DenAcceptanceWorld);
  for (const item of state.invalidInputs) {
    try {
      const validated = validateAndCalibrateSourceSignalConfig(item.config);
      // Must never reach mutation on invalid input
      state.mutableSourceRegistry.set("NotATeslaApp", validated as unknown as Record<string, unknown>);
    } catch (error) {
      const err = error as { code?: string; message?: string };
      state.rejectionErrors.push({
        label: item.label,
        code: String(err.code || "UNKNOWN"),
        message: String(err.message || error),
      });
    }
  }
});

Then("it is rejected with an explicit error and no partial state is written", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.equal(state.rejectionErrors.length, state.invalidInputs.length);
  const codes = state.rejectionErrors.map((e) => e.code);
  assert.ok(codes.includes("UNKNOWN_TERM_PACK"));
  assert.ok(codes.includes("INVALID_SIGNAL_THRESHOLD"));
  assert.ok(codes.includes("CONFLICTING_SIGNAL_KEYWORDS"));

  const original = NEWS_SOURCE_CATALOG.find((s) => s.name === "NotATeslaApp")?.config;
  assert.deepEqual(state.mutableSourceRegistry.get("NotATeslaApp"), original);
});

Given("the change for DEN-13 was already applied", function () {
  const state = getState(this as DenAcceptanceWorld);
  state.fixtures = loadFixtures();
  state.idempotentCatalogSnapshotBefore = JSON.stringify(NEWS_SOURCE_CATALOG);
  state.appliedWriteCount = 0;

  const calibratedConfigs: Record<string, unknown> = {};
  for (const source of NEWS_SOURCE_CATALOG) {
    calibratedConfigs[source.name] = validateAndCalibrateSourceSignalConfig(source.config, {
      allowEmptyTermPacksAsAll: true,
    });
  }
  state.appliedWriteCount += 1;
  const report = evaluateSignalCalibrationFixtures({
    fixtures: state.fixtures,
    catalog: NEWS_SOURCE_CATALOG,
    useBaselineOverrides: false,
    classifyTopicFn: classifyTopic,
  });
  state.idempotentFirstRun = { report, calibratedConfigs };
});

When("the same operation runs again", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.fixtures);
  assert.ok(state.idempotentFirstRun);

  const calibratedConfigs: Record<string, unknown> = {};
  for (const source of NEWS_SOURCE_CATALOG) {
    calibratedConfigs[source.name] = validateAndCalibrateSourceSignalConfig(source.config, {
      allowEmptyTermPacksAsAll: true,
    });
  }
  if (JSON.stringify(calibratedConfigs) !== JSON.stringify(state.idempotentFirstRun.calibratedConfigs)) {
    state.appliedWriteCount += 1;
  }
  const report = evaluateSignalCalibrationFixtures({
    fixtures: state.fixtures,
    catalog: NEWS_SOURCE_CATALOG,
    useBaselineOverrides: false,
    classifyTopicFn: classifyTopic,
  });
  state.idempotentSecondRun = { report, calibratedConfigs };
});

Then("the result is unchanged and no duplicate record, file or pull request is created", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.idempotentFirstRun);
  assert.ok(state.idempotentSecondRun);
  assert.deepEqual(state.idempotentSecondRun.calibratedConfigs, state.idempotentFirstRun.calibratedConfigs);
  assert.deepEqual(state.idempotentSecondRun.report, state.idempotentFirstRun.report);
  assert.equal(JSON.stringify(NEWS_SOURCE_CATALOG), state.idempotentCatalogSnapshotBefore);
  assert.equal(state.appliedWriteCount, 1);
});
