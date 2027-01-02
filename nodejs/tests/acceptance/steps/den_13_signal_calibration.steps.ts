import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import request from "supertest";
import { Given, Then, When } from "@cucumber/cucumber";
import type { DenAcceptanceWorld } from "../support/world.js";
import { NEWS_SOURCE_CATALOG } from "../../../src/services/newsSources/catalog.js";
import { classifyTopic } from "../../../src/services/extraction.js";
import * as taxonomy from "../../../src/services/taxonomy.js";
import { createSourcesRouter } from "../../../src/routes/sources.js";
import {
  SIGNAL_CALIBRATION_BASELINE_OVERRIDES,
  canonicalizeSourceConfigWithSignalCalibration,
  evaluateSignalCalibrationFixtures,
  validateAndCalibrateSourceSignalConfig,
  type SignalCalibrationEvaluationReport,
  type SignalCalibrationFixtureSet,
} from "../../../src/services/signalCalibration.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_PATH = path.resolve(__dirname, "..", "..", "fixtures", "signals", "calibrationFixtures.v1.json");
const EXISTING_SOURCE_ID = "64b000000000000000000001";

type Den13WorldState = {
  fixtures: SignalCalibrationFixtureSet | null;
  baselineReport: SignalCalibrationEvaluationReport | null;
  calibratedReport: SignalCalibrationEvaluationReport | null;
  invalidInputs: Array<{ label: string; config: unknown }>;
  mutableSourceRegistry: Map<string, Record<string, unknown>>;
  rejectionErrors: Array<{ label: string; code: string; message: string }>;
  httpRejectionStatuses: Array<{ label: string; route: string; status: number; code: string | null }>;
  dbWriteCount: number;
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
    httpRejectionStatuses: [],
    dbWriteCount: 0,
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

Given("the versioned EV and physical-AI signal calibration fixture corpus and built-in source catalog", function () {
  const state = getState(this as DenAcceptanceWorld);
  state.fixtures = loadFixtures();
  assert.equal(state.fixtures.version, 1);
  assert.ok(state.fixtures.cases.length >= 18);
  assert.ok(NEWS_SOURCE_CATALOG.length >= 30);
});

When("the fixture corpus is evaluated against pre-calibration baselines and calibrated source configs", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.fixtures, "Calibration fixtures must be loaded");

  state.baselineReport = evaluateSignalCalibrationFixtures({
    fixtures: state.fixtures,
    catalog: NEWS_SOURCE_CATALOG,
    useBaselineOverrides: true,
    baselineOverrides: SIGNAL_CALIBRATION_BASELINE_OVERRIDES,
    classifyTopicFn: classifyTopic,
  });

  state.calibratedReport = evaluateSignalCalibrationFixtures({
    fixtures: state.fixtures,
    catalog: NEWS_SOURCE_CATALOG,
    useBaselineOverrides: false,
    classifyTopicFn: classifyTopic,
  });
});

Then(
  "the calibrated false-negative rate is strictly lower than baseline with zero false negatives or false positives",
  function () {
    const state = getState(this as DenAcceptanceWorld);
    assert.ok(state.baselineReport, "Baseline calibration report missing");
    assert.ok(state.calibratedReport, "Calibrated report missing");

    assert.ok(state.baselineReport.falseNegatives > 0, "Baseline must contain false negatives to verify improvement");
    assert.ok(
      state.calibratedReport.falseNegativeRate < state.baselineReport.falseNegativeRate,
      `Expected calibrated FNR (${state.calibratedReport.falseNegativeRate}) < baseline FNR (${state.baselineReport.falseNegativeRate})`,
    );
    assert.equal(state.calibratedReport.falseNegatives, 0, "Expected zero false negatives on calibrated EV/AI signal fixtures");
    assert.equal(state.calibratedReport.falsePositives, 0, "Expected zero false positives on noise fixtures");
  },
);

Then(
  "accepted fixtures maintain full topic classification precision across EV, Battery, BMS, SDV, AV, and Vehicle Software",
  function () {
    const state = getState(this as DenAcceptanceWorld);
    assert.ok(state.baselineReport, "Baseline calibration report missing");
    assert.ok(state.calibratedReport, "Calibrated report missing");

    assert.ok(
      state.calibratedReport.topicPrecision >= state.baselineReport.topicPrecision,
      `Expected calibrated topic precision (${state.calibratedReport.topicPrecision}) >= baseline (${state.baselineReport.topicPrecision})`,
    );
    assert.equal(state.calibratedReport.topicPrecision, 1, "Expected 100% topic precision on accepted fixtures");

    const acceptedTopics = new Set(
      state.calibratedReport.outcomes.filter((item) => item.actualAccepted).map((item) => item.predictedTopic),
    );
    for (const topic of ["EV", "BATTERY", "BMS", "SDV", "AV", "VEHICLE_SOFTWARE"]) {
      assert.ok(acceptedTopics.has(topic), `Expected accepted calibrated fixtures to cover topic ${topic}`);
    }
  },
);

Then("the taxonomy exposes calibrated EV battery, megawatt charging, and SDV zonal OTA term packs", function () {
  const groupIds = taxonomy.listTrendPacks().flatMap((g) => g.packs.map((p) => p.id));
  assert.ok(groupIds.includes("ev_battery_cell_chemistry"));
  assert.ok(groupIds.includes("ev_megawatt_charging_grid"));
  assert.ok(groupIds.includes("sdv_zonal_ota_software"));
});

Given(
  "source signal payloads containing unknown term packs, out-of-range thresholds, conflicting keywords, or non-object configs",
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
      {
        label: "non_object_config",
        config: ["not-a-config-object"],
      },
    ];
    state.rejectionErrors = [];
    state.httpRejectionStatuses = [];
    state.dbWriteCount = 0;
  },
);

When("source signal calibration and source mutation routes validate those payloads", async function () {
  const state = getState(this as DenAcceptanceWorld);

  // Mount the real createSourcesRouter with an in-memory SourceModel port adapter
  const inMemorySourceModel = {
    exists: async () => null,
    create: async (doc: Record<string, unknown>) => {
      state.dbWriteCount += 1;
      state.mutableSourceRegistry.set(String(doc.name), doc.config as Record<string, unknown>);
      return { toObject: () => ({ _id: EXISTING_SOURCE_ID, ...doc }) };
    },
    findById: () => ({
      lean: async () => ({
        _id: EXISTING_SOURCE_ID,
        name: "NotATeslaApp",
        sourceType: "rss",
        enabled: true,
        priority: 100,
        pollingMinutes: 180,
        tags: ["Tesla", "FSD"],
        config: state.mutableSourceRegistry.get("NotATeslaApp") ?? {},
        auth: null,
      }),
    }),
    findOneAndUpdate: (_filter: unknown, update: { $set: { config: Record<string, unknown> } }) => ({
      lean: async () => {
        state.dbWriteCount += 1;
        state.mutableSourceRegistry.set("NotATeslaApp", update.$set.config);
        return { _id: EXISTING_SOURCE_ID, name: "NotATeslaApp", sourceType: "rss", config: update.$set.config };
      },
    }),
  };

  const app = express();
  app.use(express.json());
  app.use(
    createSourcesRouter({
      sourceModel: inMemorySourceModel as any,
      authorizeSourceMutation: async () => undefined,
    }),
  );

  for (const item of state.invalidInputs) {
    try {
      const validated = validateAndCalibrateSourceSignalConfig(item.config);
      state.mutableSourceRegistry.set("NotATeslaApp", validated as unknown as Record<string, unknown>);
    } catch (error) {
      const err = error as { code?: string; message?: string };
      state.rejectionErrors.push({
        label: item.label,
        code: String(err.code || "UNKNOWN"),
        message: String(err.message || error),
      });
    }

    const createRes = await request(app)
      .post("/sources")
      .send({ name: `Invalid-${item.label}`, sourceType: "rss", config: item.config });
    state.httpRejectionStatuses.push({
      label: item.label,
      route: "POST /sources",
      status: createRes.status,
      code: createRes.body?.code ?? null,
    });

    const updateRes = await request(app)
      .put(`/sources/${EXISTING_SOURCE_ID}`)
      .send({ config: item.config });
    state.httpRejectionStatuses.push({
      label: item.label,
      route: "PUT /sources/:sourceId",
      status: updateRes.status,
      code: updateRes.body?.code ?? null,
    });

    const previewRes = await request(app)
      .post("/sources/test-scrape")
      .send({ sourceType: "rss", config: item.config });
    state.httpRejectionStatuses.push({
      label: item.label,
      route: "POST /sources/test-scrape",
      status: previewRes.status,
      code: previewRes.body?.code ?? null,
    });
  }
});

Then("every invalid payload fails closed with an explicit calibration error code and HTTP 400", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.equal(state.rejectionErrors.length, state.invalidInputs.length);
  const codes = state.rejectionErrors.map((e) => e.code);
  assert.ok(codes.includes("UNKNOWN_TERM_PACK"));
  assert.ok(codes.includes("INVALID_SIGNAL_THRESHOLD"));
  assert.ok(codes.includes("CONFLICTING_SIGNAL_KEYWORDS"));
  assert.ok(codes.includes("INVALID_SIGNAL_CONFIG"));

  assert.equal(state.httpRejectionStatuses.length, state.invalidInputs.length * 3);
  for (const httpResult of state.httpRejectionStatuses) {
    assert.equal(httpResult.status, 400, `Expected HTTP 400 on ${httpResult.route} for ${httpResult.label}`);
    assert.ok(httpResult.code, `Expected explicit error code in HTTP 400 body on ${httpResult.route} for ${httpResult.label}`);
  }
});

Then("no partial source configuration is persisted to the registry", function () {
  const state = getState(this as DenAcceptanceWorld);
  const original = NEWS_SOURCE_CATALOG.find((s) => s.name === "NotATeslaApp")?.config;
  assert.equal(state.dbWriteCount, 0);
  assert.deepEqual(state.mutableSourceRegistry.get("NotATeslaApp"), original);
});

Given("the built-in source catalog has already been validated and evaluated against the fixture corpus", function () {
  const state = getState(this as DenAcceptanceWorld);
  state.fixtures = loadFixtures();
  state.idempotentCatalogSnapshotBefore = JSON.stringify(NEWS_SOURCE_CATALOG);
  state.appliedWriteCount = 0;

  const calibratedConfigs: Record<string, unknown> = {};
  for (const source of NEWS_SOURCE_CATALOG) {
    calibratedConfigs[source.name] = canonicalizeSourceConfigWithSignalCalibration(source.config);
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

When("source signal calibration and fixture evaluation execute a second time", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.fixtures);
  assert.ok(state.idempotentFirstRun);

  const calibratedConfigs: Record<string, unknown> = {};
  for (const source of NEWS_SOURCE_CATALOG) {
    calibratedConfigs[source.name] = canonicalizeSourceConfigWithSignalCalibration(
      state.idempotentFirstRun.calibratedConfigs[source.name],
    );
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

Then(
  "canonical source configurations and evaluation metrics are identical with no duplicate entries or catalog mutation",
  function () {
    const state = getState(this as DenAcceptanceWorld);
    assert.ok(state.idempotentFirstRun);
    assert.ok(state.idempotentSecondRun);
    assert.deepEqual(state.idempotentSecondRun.calibratedConfigs, state.idempotentFirstRun.calibratedConfigs);
    assert.deepEqual(state.idempotentSecondRun.report, state.idempotentFirstRun.report);
    assert.equal(JSON.stringify(NEWS_SOURCE_CATALOG), state.idempotentCatalogSnapshotBefore);
    assert.equal(state.appliedWriteCount, 1);
  },
);
