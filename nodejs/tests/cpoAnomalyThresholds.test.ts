import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CPO_ANOMALY_ENV_KEYS,
  DEFAULT_CPO_ANOMALY_THRESHOLDS,
  deriveSnapshotConfidence,
  evaluateCpoSnapshotAnomalies,
  historyEntryToCpoAnomalySnapshot,
  resolveCpoAnomalyThresholds,
  reviewResultToCpoAnomalySnapshot,
  type CpoPricingAnomalyLineInput,
  type CpoPricingAnomalySnapshotInput,
} from "../src/services/cpoAnomalyThresholds.js";
import {
  evaluateCpoSnapshotAnomalies as barrelEvaluateCpoSnapshotAnomalies,
  resolveCpoAnomalyThresholds as barrelResolveCpoAnomalyThresholds,
  type CpoHistoryEntry,
} from "../src/services/cpoPricingEngine/index.js";
import type { CpoPricingReviewResult } from "../src/services/cpoPricing/types.js";

function line(
  tariffCode: string,
  unitPriceTlPerKwh: number,
  connectorType: "ac" | "dc" | "other" = "ac",
): CpoPricingAnomalyLineInput {
  return {
    categoryName: connectorType === "dc" ? "DC Soket" : connectorType === "ac" ? "AC Soket" : "Diger",
    tariffCode,
    connectorLabel: tariffCode,
    connectorType,
    unitPriceTlPerKwh,
  };
}

function snapshot(
  cpoKey: string,
  snapshotId: string,
  fetchedAt: string,
  lines: CpoPricingAnomalyLineInput[],
  extra: Partial<CpoPricingAnomalySnapshotInput> = {},
): CpoPricingAnomalySnapshotInput {
  return {
    cpoKey,
    snapshotId,
    sourceType: "official",
    fetchedAt,
    lines,
    ...extra,
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("cpoAnomalyThresholds", () => {
  it("resolves defaults, environment overrides, and explicit overrides with safe bounds", () => {
    expect(resolveCpoAnomalyThresholds({}, {})).toEqual(DEFAULT_CPO_ANOMALY_THRESHOLDS);

    vi.stubEnv(CPO_ANOMALY_ENV_KEYS.acDeltaPercentThreshold, "12.5");
    vi.stubEnv(CPO_ANOMALY_ENV_KEYS.dcDeltaPercentThreshold, "25");
    vi.stubEnv(CPO_ANOMALY_ENV_KEYS.minAbsoluteDeltaTlPerKwh, "0.75");
    vi.stubEnv(CPO_ANOMALY_ENV_KEYS.maxAbsoluteJumpTlPerKwh, "6");
    vi.stubEnv(CPO_ANOMALY_ENV_KEYS.minConfidenceFloor, "0.8");
    vi.stubEnv(CPO_ANOMALY_ENV_KEYS.historyWindowSize, "5");

    const fromEnv = resolveCpoAnomalyThresholds();
    expect(fromEnv).toEqual({
      acDeltaPercentThreshold: 12.5,
      dcDeltaPercentThreshold: 25,
      otherDeltaPercentThreshold: DEFAULT_CPO_ANOMALY_THRESHOLDS.otherDeltaPercentThreshold,
      minAbsoluteDeltaTlPerKwh: 0.75,
      maxAbsoluteJumpTlPerKwh: 6,
      minConfidenceFloor: 0.8,
      historyWindowSize: 5,
    });

    const withOverrides = resolveCpoAnomalyThresholds(
      {
        acDeltaPercentThreshold: 18,
        minConfidenceFloor: 1.4,
      },
      {
        [CPO_ANOMALY_ENV_KEYS.acDeltaPercentThreshold]: "invalid",
        [CPO_ANOMALY_ENV_KEYS.dcDeltaPercentThreshold]: "-5",
      },
    );
    expect(withOverrides.acDeltaPercentThreshold).toBe(18);
    expect(withOverrides.dcDeltaPercentThreshold).toBe(DEFAULT_CPO_ANOMALY_THRESHOLDS.dcDeltaPercentThreshold);
    expect(withOverrides.minConfidenceFloor).toBe(1);

    expect(barrelResolveCpoAnomalyThresholds).toBe(resolveCpoAnomalyThresholds);
    expect(barrelEvaluateCpoSnapshotAnomalies).toBe(evaluateCpoSnapshotAnomalies);
  });

  it("applies separate AC and DC percentage thresholds against historical snapshots", () => {
    const baseline = snapshot("zes", "snap-1", "2026-09-01T10:00:00.000Z", [
      line("AC-01", 10, "ac"),
      line("DC-01", 15, "dc"),
    ]);

    // +17% on AC (exceeds default 15%) vs +17% on DC (under default 20%)
    const currentAcSpike = snapshot("zes", "snap-2", "2026-09-02T10:00:00.000Z", [
      line("AC-01", 11.7, "ac"),
      line("DC-01", 17.55, "dc"),
    ]);

    const acResult = evaluateCpoSnapshotAnomalies({
      current: currentAcSpike,
      historicalSnapshots: [baseline],
    });
    expect(acResult.status).toBe("alert");
    expect(acResult.alertTriggered).toBe(true);
    expect(acResult.reviewRequired).toBe(false);
    expect(acResult.reasons.map((item) => item.code)).toEqual(["AC_PRICE_DELTA_EXCEEDED"]);
    expect(acResult.summary.maxAcDeltaPercent).toBe(17);
    expect(acResult.summary.maxDcDeltaPercent).toBe(17);

    // +22% on DC (exceeds default 20%)
    const currentDcSpike = snapshot("zes", "snap-3", "2026-09-02T10:00:00.000Z", [
      line("AC-01", 10.5, "ac"),
      line("DC-01", 18.3, "dc"),
    ]);
    const dcResult = evaluateCpoSnapshotAnomalies({
      current: currentDcSpike,
      historicalSnapshots: [baseline],
    });
    expect(dcResult.status).toBe("alert");
    expect(dcResult.reasons.map((item) => item.code)).toEqual(["DC_PRICE_DELTA_EXCEEDED"]);
  });

  it("enforces both the minimum absolute noise guard and maximum absolute jump guard", () => {
    const smallBaseBaseline = snapshot("trugo", "snap-1", "2026-09-01T10:00:00.000Z", [
      line("AC-LOW", 1.0, "ac"),
      line("DC-HIGH", 30.0, "dc"),
    ]);

    // Small-denominator +30% (+0.30 TL/kWh < 0.50 floor) is suppressed by noise guard
    // Large-denominator +18.33% (+5.50 TL/kWh >= 5.00 ceiling) fires ABSOLUTE_JUMP_EXCEEDED
    const evaluated = evaluateCpoSnapshotAnomalies({
      current: snapshot("trugo", "snap-2", "2026-09-02T10:00:00.000Z", [
        line("AC-LOW", 1.3, "ac"),
        line("DC-HIGH", 35.5, "dc"),
      ]),
      historicalSnapshots: [smallBaseBaseline],
    });

    expect(evaluated.status).toBe("alert");
    expect(evaluated.summary.guardedByMinAbsoluteCount).toBe(1);
    expect(evaluated.reasons.map((item) => item.code)).toEqual(["ABSOLUTE_JUMP_EXCEEDED"]);

    const acLineEval = evaluated.lineEvaluations.find((item) => item.tariffCode === "AC-LOW");
    expect(acLineEval?.guardedByMinAbsoluteDelta).toBe(true);
    expect(acLineEval?.exceedsPercentThreshold).toBe(false);

    // Disabling minAbsoluteDeltaTlPerKwh lets the 30% AC change alert
    const strictFloor = evaluateCpoSnapshotAnomalies({
      current: snapshot("trugo", "snap-2", "2026-09-02T10:00:00.000Z", [
        line("AC-LOW", 1.3, "ac"),
      ]),
      historicalSnapshots: [smallBaseBaseline],
      thresholdOverrides: { minAbsoluteDeltaTlPerKwh: 0 },
    });
    expect(strictFloor.reasons.map((item) => item.code)).toEqual(["AC_PRICE_DELTA_EXCEEDED"]);

    // Setting percentage and jump thresholds to 0 disables them cleanly without alerting unchanged lines
    const disabledGuards = evaluateCpoSnapshotAnomalies({
      current: snapshot("trugo", "snap-2", "2026-09-02T10:00:00.000Z", [
        line("AC-LOW", 1.0, "ac"),
      ]),
      historicalSnapshots: [smallBaseBaseline],
      thresholdOverrides: { acDeltaPercentThreshold: 0, maxAbsoluteJumpTlPerKwh: 0 },
    });
    expect(disabledGuards.status).toBe("ok");
  });

  it("flags low-confidence snapshots for review using explicit or derived confidence", () => {
    const baseline = snapshot("esarj", "snap-1", "2026-09-01T10:00:00.000Z", [line("AC-01", 10, "ac")]);

    const explicitLow = evaluateCpoSnapshotAnomalies({
      current: snapshot("esarj", "snap-2", "2026-09-02T10:00:00.000Z", [line("AC-01", 10.2, "ac")], {
        confidence: 0.62,
      }),
      historicalSnapshots: [baseline],
    });
    expect(explicitLow.status).toBe("review");
    expect(explicitLow.alertTriggered).toBe(false);
    expect(explicitLow.reviewRequired).toBe(true);
    expect(explicitLow.lowConfidenceReview).toBe(true);
    expect(explicitLow.confidenceSource).toBe("explicit");
    expect(explicitLow.reasons.map((item) => item.code)).toEqual(["LOW_CONFIDENCE"]);

    const derivedAggWithWarning = deriveSnapshotConfidence({
      sourceType: "aggregator",
      lines: [line("AC-01", 10, "ac")],
      warnings: ["aggregator_fallback_stale_cache"],
    });
    expect(derivedAggWithWarning).toEqual({ confidence: 0.65, source: "derived" });

    const combinedAlertAndReview = evaluateCpoSnapshotAnomalies({
      current: snapshot("esarj", "snap-3", "2026-09-02T10:00:00.000Z", [line("AC-01", 13, "ac")], {
        sourceType: "aggregator",
        warnings: ["aggregator_fallback_stale_cache"],
      }),
      historicalSnapshots: [baseline],
    });
    expect(combinedAlertAndReview.status).toBe("alert");
    expect(combinedAlertAndReview.alertTriggered).toBe(true);
    expect(combinedAlertAndReview.reviewRequired).toBe(true);
    expect(combinedAlertAndReview.lowConfidenceReview).toBe(true);
    expect(combinedAlertAndReview.reasons.map((item) => item.code)).toEqual([
      "AC_PRICE_DELTA_EXCEEDED",
      "LOW_CONFIDENCE",
    ]);

    const emptyCurrent = evaluateCpoSnapshotAnomalies({
      current: snapshot("esarj", "snap-4", "2026-09-02T10:00:00.000Z", []),
      historicalSnapshots: [baseline],
    });
    expect(emptyCurrent.status).toBe("review");
    expect(emptyCurrent.reasons.map((item) => item.code)).toEqual([
      "EMPTY_TARIFF_SNAPSHOT",
      "LOW_CONFIDENCE",
    ]);
  });

  it("compares deterministically against unordered multi-snapshot history and supports adapters", () => {
    const older = snapshot("solarsarj", "snap-1", "2026-09-01T10:00:00.000Z", [line("AC-01", 8.0, "ac")]);
    const middle = snapshot("solarsarj", "snap-2", "2026-09-02T10:00:00.000Z", [line("AC-01", 8.5, "ac")]);
    const latestPrev = snapshot("solarsarj", "snap-3", "2026-09-03T10:00:00.000Z", [line("AC-01", 9.0, "ac")]);
    const future = snapshot("solarsarj", "snap-99", "2026-09-10T10:00:00.000Z", [line("AC-01", 50.0, "ac")]);
    const otherCpo = snapshot("zes", "snap-zes", "2026-09-03T10:00:00.000Z", [line("AC-01", 1.0, "ac")]);
    const current = snapshot("solarsarj", "snap-4", "2026-09-04T10:00:00.000Z", [line("AC-01", 10.2, "ac")]);

    const evalA = evaluateCpoSnapshotAnomalies({
      current,
      historicalSnapshots: [older, future, latestPrev, otherCpo, current, middle],
    });
    const evalB = evaluateCpoSnapshotAnomalies({
      current,
      historicalSnapshots: [middle, older, latestPrev],
    });

    expect(evalA).toEqual(evalB);
    expect(evalA.baselineSnapshotId).toBe("snap-3");
    expect(evalA.historicalSnapshotCount).toBe(3);
    // Against latestPrev (9.0 -> 10.2 = +13.33% < 15%) => ok
    expect(evalA.status).toBe("ok");

    // Against historical median (8.5 -> 10.2 = +20% >= 15%) => alert!
    const medianEval = evaluateCpoSnapshotAnomalies({
      current,
      historicalSnapshots: [older, middle, latestPrev],
      baselineStrategy: "median",
    });
    expect(medianEval.status).toBe("alert");
    expect(medianEval.lineEvaluations[0]?.baselinePriceTlPerKwh).toBe(8.5);
    expect(medianEval.reasons.map((item) => item.code)).toEqual(["AC_PRICE_DELTA_EXCEEDED"]);

    const reviewResult: CpoPricingReviewResult = {
      cpoKey: "solarsarj",
      cpoName: "SolarSarj",
      sourceType: "official",
      pricingUrl: "https://solarsarj.org/fiyatlar",
      fetchedAt: "2026-09-04T10:00:00.000Z",
      sourceUpdatedAt: null,
      lines: [
        {
          categoryName: "AC Soket",
          tariffCode: "AC-01",
          connectorLabel: "AC-01",
          connectorType: "ac",
          unitPriceTlPerKwh: 10.2,
          powerKwMin: null,
          powerKwMax: null,
          currency: "TRY",
          unit: "TL/kWh",
        },
      ],
      policy: { clauses: {} },
      notes: [],
      warnings: [],
    };
    const historyEntry: CpoHistoryEntry = {
      reviewEvent: {
        id: "rev-1",
        cpoKey: "solarsarj",
        sourceType: "official",
        pricingUrl: "https://solarsarj.org/fiyatlar",
        fetchedAt: "2026-09-01T10:00:00.000Z",
        sourceUpdatedAt: null,
        pricingSnapshotId: "snap-h1",
        policySnapshotId: "pol-h1",
        notes: [],
        warnings: [],
        invariantViolations: [],
        createdAt: "2026-09-01T10:00:00.000Z",
      },
      pricingSnapshot: {
        id: "snap-h1",
        cpoKey: "solarsarj",
        sourceType: "official",
        pricingUrl: "https://solarsarj.org/fiyatlar",
        fingerprint: "abc",
        lineCount: 1,
        fetchedAt: "2026-09-01T10:00:00.000Z",
        sourceUpdatedAt: null,
        createdAt: "2026-09-01T10:00:00.000Z",
      },
      pricingLines: [
        {
          id: "line-1",
          cpoKey: "solarsarj",
          pricingSnapshotId: "snap-h1",
          productId: "prod-1",
          categoryName: "AC Soket",
          tariffCode: "AC-01",
          connectorLabel: "AC-01",
          connectorType: "ac",
          unitPriceTlPerKwh: 8.0,
          powerKwMin: null,
          powerKwMax: null,
          currency: "TRY",
          unit: "TL/kWh",
        },
      ],
      policySnapshot: {
        id: "pol-h1",
        cpoKey: "solarsarj",
        sourceType: "official",
        pricingUrl: "https://solarsarj.org/fiyatlar",
        fingerprint: "def",
        clauseCount: 0,
        fetchedAt: "2026-09-01T10:00:00.000Z",
        createdAt: "2026-09-01T10:00:00.000Z",
      },
      policyClauses: [],
    };

    const adapterEval = evaluateCpoSnapshotAnomalies({
      current: reviewResultToCpoAnomalySnapshot(reviewResult, { snapshotId: "live-1" }),
      historicalSnapshots: [historyEntryToCpoAnomalySnapshot(historyEntry)],
    });
    expect(adapterEval.status).toBe("alert");
    expect(adapterEval.reasons.map((item) => item.code)).toEqual(["AC_PRICE_DELTA_EXCEEDED"]);
  });

  it("penalizes snapshots with only invalid non-positive priced lines in derived confidence", () => {
    // RED-first check: snapshot with only unitPriceTlPerKwh <= 0 has zero valid lines
    const derived = deriveSnapshotConfidence({
      sourceType: "official",
      lines: [line("AC-01", 0, "ac"), line("DC-01", -3, "dc")],
    });
    expect(derived).toEqual({ confidence: 0.5, source: "derived" });
  });

  it("covers other connector anomalies, price drops, unmatched lines, invariant penalties, and sorting", () => {
    const preResolved = resolveCpoAnomalyThresholds(
      { historyWindowSize: 200 },
      { [CPO_ANOMALY_ENV_KEYS.acDeltaPercentThreshold]: "", [CPO_ANOMALY_ENV_KEYS.historyWindowSize]: "0" },
    );
    expect(preResolved.historyWindowSize).toBe(100);
    expect(preResolved.acDeltaPercentThreshold).toBe(DEFAULT_CPO_ANOMALY_THRESHOLDS.acDeltaPercentThreshold);

    const historyInvalidFallback = resolveCpoAnomalyThresholds(
      { historyWindowSize: 0 },
      { [CPO_ANOMALY_ENV_KEYS.historyWindowSize]: "not-an-int" },
    );
    expect(historyInvalidFallback.historyWindowSize).toBe(DEFAULT_CPO_ANOMALY_THRESHOLDS.historyWindowSize);

    const invariantConfidence = deriveSnapshotConfidence({
      sourceType: "official",
      lines: [line("AC-01", 10, "ac")],
      invariantViolations: [
        { code: "e1", severity: "error", message: "err", path: "lines[0]" },
        { code: "w1", severity: "warning", message: "warn", path: "lines[0]" },
      ],
    });
    expect(invariantConfidence).toEqual({ confidence: 0.65, source: "derived" });

    expect(
      deriveSnapshotConfidence({
        sourceType: "official",
        lines: [line("AC-01", 10, "ac")],
        confidence: 0,
      }),
    ).toEqual({ confidence: 0, source: "explicit" });

    const baseline = snapshot("othercpo", "snap-z1", "2026-09-01T10:00:00.000Z", [
      line("OTH-01", 10, "other"),
      line("DC-02", 20, "dc"),
      line("DC-01", 20, "dc"),
      line("ZERO-HIST", 0, "ac"),
    ]);
    const h2 = snapshot("othercpo", "snap-2", "2026-09-02T10:00:00.000Z", [line("OTH-01", 12, "other")]);
    const h3 = snapshot("othercpo", "snap-3", "2026-09-03T10:00:00.000Z", [line("OTH-01", 14, "other")]);
    const invalidDateHist = snapshot("othercpo", "snap-0", "invalid-date", [line("OTH-01", 9, "other")]);
    const tieDateHistA = snapshot("othercpo", "snap-tie-a", "2026-09-01T10:00:00.000Z", [line("OTH-01", 10, "other")]);

    const currentDropAndOther = snapshot("othercpo", "snap-4", "2026-09-04T10:00:00.000Z", [
      line("OTH-01", 13, "other"),
      { categoryName: "Diger", tariffCode: "OTH-01", connectorLabel: "B-Label", connectorType: "chademo" as any, unitPriceTlPerKwh: 13 },
      { categoryName: "Diger", tariffCode: "OTH-01", connectorLabel: "A-Label", connectorType: "other", unitPriceTlPerKwh: 13 },
      line("DC-02", 14, "dc"),
      line("DC-01", 14, "dc"),
      line("NEW-01", 11, "ac"),
      line("ZERO-CURR", 0, "ac"),
    ]);

    const evaluated = evaluateCpoSnapshotAnomalies({
      current: currentDropAndOther,
      historicalSnapshots: [baseline, invalidDateHist, tieDateHistA],
      thresholds: resolveCpoAnomalyThresholds({ minConfidenceFloor: 0 }),
    });

    expect(evaluated.status).toBe("alert");
    expect(evaluated.baselineSnapshotId).toBe("snap-z1");
    expect(evaluated.lowConfidenceReview).toBe(false);
    expect(evaluated.summary.unmatchedCurrentLines).toBe(3);
    expect(evaluated.reasons.map((r) => `${r.code}:${r.tariffCode}:${r.connectorLabel}`)).toEqual([
      "ABSOLUTE_JUMP_EXCEEDED:DC-01:DC-01",
      "ABSOLUTE_JUMP_EXCEEDED:DC-02:DC-02",
      "DC_PRICE_DELTA_EXCEEDED:DC-01:DC-01",
      "DC_PRICE_DELTA_EXCEEDED:DC-02:DC-02",
      "OTHER_PRICE_DELTA_EXCEEDED:OTH-01:OTH-01",
    ]);

    // Test odd-length median (10, 12, 14 -> median 12) + unmatched line in median strategy + historyWindowSize bound
    const medianOdd = evaluateCpoSnapshotAnomalies({
      current: snapshot("othercpo", "snap-5", "2026-09-05T10:00:00.000Z", [
        line("OTH-01", 15, "other"),
        line("BRAND-NEW", 9, "ac"),
      ]),
      historicalSnapshots: [invalidDateHist, baseline, h2, h3],
      thresholdOverrides: { historyWindowSize: 3 },
      baselineStrategy: "median",
    });
    expect(medianOdd.historicalSnapshotCount).toBe(3);
    expect(medianOdd.lineEvaluations.find((l) => l.tariffCode === "OTH-01")?.baselinePriceTlPerKwh).toBe(12);
    expect(medianOdd.lineEvaluations.find((l) => l.tariffCode === "BRAND-NEW")?.historicalMedianTlPerKwh).toBeNull();

    // No historical snapshots at all + adapter optional explicit confidence
    const noHistory = evaluateCpoSnapshotAnomalies({
      current: reviewResultToCpoAnomalySnapshot(
        {
          cpoKey: "solarsarj",
          cpoName: "SolarSarj",
          sourceType: "official",
          pricingUrl: "https://solarsarj.org/fiyatlar",
          fetchedAt: "invalid-current-date",
          sourceUpdatedAt: null,
          lines: [
            {
              categoryName: "AC Soket",
              tariffCode: "AC-01",
              connectorLabel: "AC-01",
              connectorType: "ac",
              unitPriceTlPerKwh: 10,
              powerKwMin: null,
              powerKwMax: null,
              currency: "TRY",
              unit: "TL/kWh",
            },
          ],
          policy: { clauses: {} },
          notes: [],
          warnings: [],
        },
        { confidence: 0.9 },
      ),
    });
    expect(noHistory.status).toBe("ok");
    expect(noHistory.baselineSnapshotId).toBeNull();
    expect(noHistory.confidence).toBe(0.9);
  });
});
