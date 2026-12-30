import fs from "node:fs";
import path from "node:path";
import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { Topic } from "../src/domain/persistence.js";
import { classifyTopic } from "../src/services/extraction.js";
import { NEWS_SOURCE_CATALOG, validateNewsSourceCatalog } from "../src/services/newsSources/catalog.js";
import { evaluate2026Signal, listTrendPacks, parseSourceSignalConfig } from "../src/services/taxonomy.js";
import {
  SIGNAL_CALIBRATION_BASELINE_OVERRIDES,
  SIGNAL_CALIBRATION_LIMITS,
  SignalCalibrationError,
  evaluateSignalCalibrationFixtures,
  resolveSignalCalibrationPolicyFromEnv,
  validateAndCalibrateSourceSignalConfig,
  type SignalCalibrationFixtureSet,
} from "../src/services/signalCalibration.js";

const fixturePath = path.resolve(process.cwd(), "tests", "fixtures", "signals", "calibrationFixtures.v1.json");
const fixtures = JSON.parse(fs.readFileSync(fixturePath, "utf8")) as SignalCalibrationFixtureSet;

describe("DEN-13 [LOG-REL-002] source-specific signal thresholds and term-pack calibration", () => {
  it("loads versioned signal calibration fixtures and lowers false-negative rate without reducing topic precision", () => {
    expect(fixtures.version).toBe(1);
    expect(fixtures.cases.length).toBeGreaterThanOrEqual(18);

    const baseline = evaluateSignalCalibrationFixtures({
      fixtures,
      catalog: NEWS_SOURCE_CATALOG,
      useBaselineOverrides: true,
      baselineOverrides: SIGNAL_CALIBRATION_BASELINE_OVERRIDES,
      classifyTopicFn: classifyTopic,
    });
    const calibrated = evaluateSignalCalibrationFixtures({
      fixtures,
      catalog: NEWS_SOURCE_CATALOG,
      useBaselineOverrides: false,
      classifyTopicFn: classifyTopic,
    });

    expect(baseline.falseNegatives).toBeGreaterThan(0);
    expect(calibrated.falseNegatives).toBe(0);
    expect(calibrated.falsePositives).toBe(0);
    expect(calibrated.falseNegativeRate).toBeLessThan(baseline.falseNegativeRate);
    expect(calibrated.topicPrecision).toBeGreaterThanOrEqual(baseline.topicPrecision);
    expect(calibrated.topicPrecision).toBe(1);
  });

  it("exposes calibrated EV/Battery, Megawatt Charging, and SDV Zonal/OTA term packs alongside 2026 AI/AV packs", () => {
    const groups = listTrendPacks();
    const packIds = groups.flatMap((group) => group.packs.map((pack) => pack.id));
    expect(packIds).toEqual(
      expect.arrayContaining([
        "nvidia_cot_trajectories",
        "nvidia_vla",
        "tesla_actually_smart_summon",
        "tesla_supervised_vs_unsupervised_l4",
        "tesla_end_to_end_neural_pillars",
        "tesla_zero_intervention_commute",
        "openai_long_horizon_tasks",
        "openai_agentic_security",
        "ev_battery_cell_chemistry",
        "ev_megawatt_charging_grid",
        "sdv_zonal_ota_software",
      ]),
    );
  });

  it("matches calibrated terminology across Tesla FSD, NVIDIA Cosmos/Drive Thor/Halos, OpenAI agents, and EV/SDV packs", () => {
    const teslaSource = NEWS_SOURCE_CATALOG.find((item) => item.name === "(Not An) FSD Tracker");
    expect(teslaSource).toBeDefined();
    const teslaSignal = evaluate2026Signal(
      {
        title: "FSD v13.5 critical disengagement rate improves on urban commutes",
        summary: "Miles per disengagement reaches new peak in crowdsourced fleet data.",
      },
      parseSourceSignalConfig(teslaSource!.config),
    );
    expect(teslaSignal.accepted).toBe(true);
    expect(teslaSignal.is2026Trend).toBe(true);
    expect(teslaSignal.trendPack).toBe("tesla_zero_intervention_commute");

    const nvidiaSource = NEWS_SOURCE_CATALOG.find((item) => item.name === "NVIDIA Newsroom");
    expect(nvidiaSource).toBeDefined();
    const nvidiaSignal = evaluate2026Signal(
      {
        title: "NVIDIA unveils Cosmos world foundation model for Drive Thor vehicle platforms",
        summary: "Sensor-to-actuator physical AI simulation enters automotive production.",
      },
      parseSourceSignalConfig(nvidiaSource!.config),
    );
    expect(nvidiaSignal.accepted).toBe(true);
    expect(nvidiaSignal.is2026Trend).toBe(true);

    const openaiSource = NEWS_SOURCE_CATALOG.find((item) => item.name === "OpenAI Newsroom");
    expect(openaiSource).toBeDefined();
    const openaiSignal = evaluate2026Signal(
      {
        title: "Hardening computer-using agents against prompt injection",
        summary: "Runtime privilege boundaries isolate browser and tool execution.",
      },
      parseSourceSignalConfig(openaiSource!.config),
    );
    expect(openaiSignal.accepted).toBe(true);
    expect(openaiSignal.trendPack).toBe("openai_agentic_security");
  });

  it("preserves and improves topic precision across EV, BATTERY, BMS, SDV, AV, and VEHICLE_SOFTWARE fixtures", () => {
    expect(
      classifyTopic(
        "Rivian details zonal architecture and OTA vehicle software stack for R2 platform",
        "Software-defined vehicle consolidation cuts wiring harnesses.",
        null,
      ),
    ).toBe(Topic.SDV);
    expect(
      classifyTopic(
        "600 MWh utility BESS deployment integrates cell-level BMS thermal runaway diagnostics",
        "Predictive battery management telemetry protects grid enclosures.",
        null,
      ),
    ).toBe(Topic.BMS);
    expect(
      classifyTopic(
        "NVIDIA unveils Cosmos world foundation model for Drive Thor vehicle software platforms",
        "Automotive software stack and Drive OS middleware.",
        null,
      ),
    ).toBe(Topic.VEHICLE_SOFTWARE);
  });

  it("fails closed on invalid signal thresholds, unknown term packs, non-object configs, and conflicting keywords", () => {
    expect(() => validateAndCalibrateSourceSignalConfig(null)).toThrow(SignalCalibrationError);
    expect(() => validateAndCalibrateSourceSignalConfig("not-an-object")).toThrow(/object/i);

    expect(() =>
      validateAndCalibrateSourceSignalConfig({
        termPacks: ["unknown_pack_xyz"],
        minSignalScore: 1.5,
      }),
    ).toThrowError(expect.objectContaining({ code: "UNKNOWN_TERM_PACK" }));

    expect(() =>
      validateAndCalibrateSourceSignalConfig({
        termPacks: ["tesla_actually_smart_summon"],
        minSignalScore: -0.1,
      }),
    ).toThrowError(expect.objectContaining({ code: "INVALID_SIGNAL_THRESHOLD" }));

    expect(() =>
      validateAndCalibrateSourceSignalConfig({
        termPacks: ["tesla_actually_smart_summon"],
        minSignalScore: SIGNAL_CALIBRATION_LIMITS.maxSignalScore + 1,
      }),
    ).toThrowError(expect.objectContaining({ code: "INVALID_SIGNAL_THRESHOLD" }));

    expect(() =>
      validateAndCalibrateSourceSignalConfig({
        termPacks: ["tesla_actually_smart_summon"],
        minSignalScore: "not-a-number",
      }),
    ).toThrowError(expect.objectContaining({ code: "INVALID_SIGNAL_THRESHOLD" }));

    expect(() =>
      validateAndCalibrateSourceSignalConfig({
        includeKeywords: ["fsd", "cybercab"],
        excludeKeywords: ["Cybercab", "giveaway"],
        minSignalScore: 1.5,
      }),
    ).toThrowError(expect.objectContaining({ code: "CONFLICTING_SIGNAL_KEYWORDS" }));

    expect(() =>
      validateAndCalibrateSourceSignalConfig({
        includeKeywords: Array.from({ length: SIGNAL_CALIBRATION_LIMITS.maxKeywordsPerList + 1 }, (_, i) => `kw-${i}`),
        minSignalScore: 1.0,
      }),
    ).toThrowError(expect.objectContaining({ code: "KEYWORD_LIST_TOO_LARGE" }));

    expect(() =>
      validateAndCalibrateSourceSignalConfig({
        includeKeywords: [{ bad: true }],
      }),
    ).toThrowError(expect.objectContaining({ code: "INVALID_SIGNAL_KEYWORD" }));

    expect(() =>
      validateAndCalibrateSourceSignalConfig({
        includeKeywords: 42,
      }),
    ).toThrowError(expect.objectContaining({ code: "INVALID_SIGNAL_KEYWORD" }));

    expect(() =>
      validateAndCalibrateSourceSignalConfig({
        includeKeywords: ["x".repeat(SIGNAL_CALIBRATION_LIMITS.maxKeywordLength + 1)],
      }),
    ).toThrowError(expect.objectContaining({ code: "INVALID_SIGNAL_KEYWORD" }));

    expect(() =>
      validateAndCalibrateSourceSignalConfig({
        termPacks: [123],
      }),
    ).toThrowError(expect.objectContaining({ code: "UNKNOWN_TERM_PACK" }));

    expect(() =>
      validateAndCalibrateSourceSignalConfig({
        termPacks: 123,
      }),
    ).toThrowError(expect.objectContaining({ code: "UNKNOWN_TERM_PACK" }));

    expect(() =>
      validateAndCalibrateSourceSignalConfig({
        minSignalScore: true,
      }),
    ).toThrowError(expect.objectContaining({ code: "INVALID_SIGNAL_THRESHOLD" }));

    const csvParsed = validateAndCalibrateSourceSignalConfig(
      {
        includeKeywords: "fsd, cybercab",
        excludeKeywords: "giveaway, merch",
        termPacks: "tesla_actually_smart_summon, tesla_zero_intervention_commute",
        minSignalScore: 1.5,
      },
      { allowEmptyTermPacksAsAll: false },
    );
    expect(csvParsed.termPacks).toEqual(["tesla_actually_smart_summon", "tesla_zero_intervention_commute"]);

    const emptyAllowedFalse = validateAndCalibrateSourceSignalConfig({}, { allowEmptyTermPacksAsAll: false });
    expect(emptyAllowedFalse.termPacks).toEqual([]);

    expect(() =>
      evaluateSignalCalibrationFixtures({
        fixtures: {
          version: 1,
          cases: [
            {
              id: "missing-source",
              sourceName: "NonExistentCatalogSource",
              title: "Test",
              expectedAccepted: true,
              expectedTopic: Topic.EV,
            },
          ],
        },
        catalog: NEWS_SOURCE_CATALOG,
        classifyTopicFn: classifyTopic,
      }),
    ).toThrowError(expect.objectContaining({ code: "INVALID_SIGNAL_CONFIG" }));

    const emptyReport = evaluateSignalCalibrationFixtures({
      fixtures: { version: 1, cases: [] },
      catalog: NEWS_SOURCE_CATALOG,
      classifyTopicFn: classifyTopic,
    });
    expect(emptyReport.falseNegativeRate).toBe(0);
    expect(emptyReport.falsePositiveRate).toBe(0);
    expect(emptyReport.topicPrecision).toBe(1);

    // Catalog validator also enforces signal config validity on every catalog entry
    const baseSource = NEWS_SOURCE_CATALOG[0];
    expect(() =>
      validateNewsSourceCatalog([
        {
          ...baseSource,
          name: "Invalid Signal Source",
          config: { ...baseSource.config, termPacks: ["bad_pack_id"] },
        },
      ]),
    ).toThrow(/UNKNOWN_TERM_PACK|term pack/i);
  });

  it("reads Twelve-Factor environment threshold ceiling safely with blank-env fallback", () => {
    const defaults = resolveSignalCalibrationPolicyFromEnv({});
    expect(defaults.maxSignalScore).toBe(SIGNAL_CALIBRATION_LIMITS.maxSignalScore);
    expect(defaults.strictValidation).toBe(true);

    const blankEnv = resolveSignalCalibrationPolicyFromEnv({
      DEN_SIGNAL_CALIBRATION_MAX_SCORE: "   ",
      DEN_SIGNAL_CALIBRATION_STRICT: "",
    });
    expect(blankEnv.maxSignalScore).toBe(SIGNAL_CALIBRATION_LIMITS.maxSignalScore);
    expect(blankEnv.strictValidation).toBe(true);

    const custom = resolveSignalCalibrationPolicyFromEnv({
      DEN_SIGNAL_CALIBRATION_MAX_SCORE: "15",
      DEN_SIGNAL_CALIBRATION_STRICT: "false",
    });
    expect(custom.maxSignalScore).toBe(15);
    expect(custom.strictValidation).toBe(false);

    expect(() =>
      resolveSignalCalibrationPolicyFromEnv({
        DEN_SIGNAL_CALIBRATION_MAX_SCORE: "-5",
      }),
    ).toThrow(SignalCalibrationError);
  });

  it("is idempotent across repeated calibration and fixture evaluations and rejects invalid signal config on source API routes", async () => {
    const first = validateAndCalibrateSourceSignalConfig({
      includeKeywords: ["FSD", "fsd", " cybercab "],
      excludeKeywords: ["Giveaway", "giveaway"],
      termPacks: ["Tesla/FSD:Actually Smart Summon", "tesla_actually_smart_summon"],
      minSignalScore: 1.8,
    });
    const second = validateAndCalibrateSourceSignalConfig(first as unknown as Record<string, unknown>);
    expect(second).toEqual(first);
    expect(first.includeKeywords).toEqual(["fsd", "cybercab"]);
    expect(first.excludeKeywords).toEqual(["giveaway"]);
    expect(first.termPacks).toEqual(["tesla_actually_smart_summon"]);

    // Verify source routes fail closed with HTTP 400 and zero DB writes when signal config is invalid
    vi.resetModules();
    const createSpy = vi.fn();
    const updateSpy = vi.fn();
    vi.doMock("../src/services/platformAdmin/index.js", () => ({
      platformAdminService: () => ({
        authorizeSecretAdminAccess: vi.fn(async () => undefined),
      }),
    }));
    vi.doMock("../src/infrastructure/mongodb/models.js", () => ({
      SourceModel: {
        exists: vi.fn(async () => null),
        create: createSpy,
        findById: vi.fn(() => ({
          lean: async () => ({
            _id: "64b000000000000000000001",
            name: "Existing Source",
            sourceType: "rss",
            enabled: true,
            priority: 10,
            pollingMinutes: 60,
            tags: ["EV"],
            config: { url: "https://example.test/rss" },
            auth: null,
          }),
        })),
        findOneAndUpdate: updateSpy,
      },
      PipelineLogModel: { aggregate: vi.fn(async () => []) },
    }));

    const { createSourcesRouter } = await import("../src/routes/sources.js");
    const app = express();
    app.use(express.json());
    app.use(createSourcesRouter());

    const badCreate = await request(app)
      .post("/sources")
      .send({
        name: "Invalid Signal Pack Source",
        sourceType: "rss",
        config: {
          url: "https://example.test/rss",
          termPacks: ["nonexistent_pack"],
          minSignalScore: 2,
        },
      });
    expect(badCreate.status).toBe(400);
    expect(createSpy).not.toHaveBeenCalled();

    const badUpdate = await request(app)
      .put("/sources/64b000000000000000000001")
      .send({
        config: {
          url: "https://example.test/rss",
          minSignalScore: -3,
        },
      });
    expect(badUpdate.status).toBe(400);
    expect(updateSpy).not.toHaveBeenCalled();

    const badPreview = await request(app)
      .post("/sources/test-scrape")
      .send({
        sourceType: "rss",
        config: {
          url: "https://example.test/rss",
          includeKeywords: ["battery"],
          excludeKeywords: ["BATTERY"],
        },
      });
    expect(badPreview.status).toBe(400);

    vi.doUnmock("../src/services/platformAdmin/index.js");
    vi.doUnmock("../src/infrastructure/mongodb/models.js");
    vi.resetModules();
  });
});
