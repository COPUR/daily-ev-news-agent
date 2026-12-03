import type { CpoConnectorType, CpoPriceSourceType, CpoPricingReviewResult } from "./cpoPricing/types.js";
import type { CpoHistoryEntry, CpoInvariantViolation } from "./cpoPricingEngine/types.js";

export const CPO_ANOMALY_ENV_KEYS = Object.freeze({
  acDeltaPercentThreshold: "CPO_ANOMALY_AC_DELTA_PERCENT",
  dcDeltaPercentThreshold: "CPO_ANOMALY_DC_DELTA_PERCENT",
  otherDeltaPercentThreshold: "CPO_ANOMALY_OTHER_DELTA_PERCENT",
  minAbsoluteDeltaTlPerKwh: "CPO_ANOMALY_MIN_ABS_DELTA_TL",
  maxAbsoluteJumpTlPerKwh: "CPO_ANOMALY_MAX_ABS_JUMP_TL",
  minConfidenceFloor: "CPO_ANOMALY_MIN_CONFIDENCE",
  historyWindowSize: "CPO_ANOMALY_HISTORY_WINDOW",
} as const);

export interface CpoAnomalyThresholds {
  /** Percentage delta threshold for AC lines (e.g. 15 means >= 15%). */
  acDeltaPercentThreshold: number;
  /** Percentage delta threshold for DC lines (e.g. 20 means >= 20%). */
  dcDeltaPercentThreshold: number;
  /** Percentage delta threshold for other connector lines (e.g. 20 means >= 20%). */
  otherDeltaPercentThreshold: number;
  /** Minimum absolute TL/kWh delta required before percentage threshold triggers an alert. */
  minAbsoluteDeltaTlPerKwh: number;
  /** Hard absolute TL/kWh jump ceiling that triggers an alert regardless of percentage delta. */
  maxAbsoluteJumpTlPerKwh: number;
  /** Minimum confidence score [0..1] below which manual/operator review is required. */
  minConfidenceFloor: number;
  /** Maximum historical snapshots inspected when building a comparison baseline. */
  historyWindowSize: number;
}

export type CpoAnomalyThresholdOverrides = Partial<CpoAnomalyThresholds>;

export const DEFAULT_CPO_ANOMALY_THRESHOLDS: Readonly<CpoAnomalyThresholds> = Object.freeze({
  acDeltaPercentThreshold: 15,
  dcDeltaPercentThreshold: 20,
  otherDeltaPercentThreshold: 20,
  minAbsoluteDeltaTlPerKwh: 0.5,
  maxAbsoluteJumpTlPerKwh: 5,
  minConfidenceFloor: 0.7,
  historyWindowSize: 10,
});

export type CpoAnomalyBaselineStrategy = "latest" | "median";
export type CpoAnomalyDecisionStatus = "ok" | "review" | "alert";
export type CpoAnomalyReasonSeverity = "alert" | "review";

export type CpoAnomalyReasonCode =
  | "AC_PRICE_DELTA_EXCEEDED"
  | "DC_PRICE_DELTA_EXCEEDED"
  | "OTHER_PRICE_DELTA_EXCEEDED"
  | "ABSOLUTE_JUMP_EXCEEDED"
  | "LOW_CONFIDENCE"
  | "EMPTY_TARIFF_SNAPSHOT";

export interface CpoPricingAnomalyLineInput {
  categoryName: string;
  tariffCode: string;
  connectorLabel: string;
  connectorType: CpoConnectorType;
  unitPriceTlPerKwh: number;
}

export interface CpoPricingAnomalySnapshotInput {
  snapshotId?: string | null;
  cpoKey: string;
  sourceType?: CpoPriceSourceType;
  fetchedAt: string;
  confidence?: number | null;
  lines: readonly CpoPricingAnomalyLineInput[];
  warnings?: readonly string[];
  invariantViolations?: readonly CpoInvariantViolation[];
}

export interface CpoAnomalyReason {
  code: CpoAnomalyReasonCode;
  severity: CpoAnomalyReasonSeverity;
  connectorType: CpoConnectorType | null;
  tariffCode: string | null;
  connectorLabel: string | null;
  metric: string;
  observed: number | null;
  threshold: number | null;
  message: string;
}

export interface CpoLineAnomalyEvaluation {
  lineKey: string;
  categoryName: string;
  tariffCode: string;
  connectorLabel: string;
  connectorType: CpoConnectorType;
  baselinePriceTlPerKwh: number | null;
  currentPriceTlPerKwh: number;
  historicalMedianTlPerKwh: number | null;
  deltaAmountTlPerKwh: number | null;
  absoluteDeltaTlPerKwh: number | null;
  deltaPercent: number | null;
  absoluteDeltaPercent: number | null;
  percentThresholdApplied: number;
  exceedsPercentThreshold: boolean;
  exceedsAbsoluteJumpGuard: boolean;
  guardedByMinAbsoluteDelta: boolean;
  alertReasons: CpoAnomalyReasonCode[];
}

export interface CpoSnapshotAnomalyEvaluation {
  cpoKey: string;
  snapshotId: string | null;
  baselineSnapshotId: string | null;
  baselineStrategy: CpoAnomalyBaselineStrategy;
  historicalSnapshotCount: number;
  status: CpoAnomalyDecisionStatus;
  alertTriggered: boolean;
  reviewRequired: boolean;
  lowConfidenceReview: boolean;
  confidence: number;
  confidenceSource: "explicit" | "derived";
  thresholds: CpoAnomalyThresholds;
  reasons: CpoAnomalyReason[];
  lineEvaluations: CpoLineAnomalyEvaluation[];
  summary: {
    comparedLines: number;
    unmatchedCurrentLines: number;
    alertLineCount: number;
    guardedByMinAbsoluteCount: number;
    maxAcDeltaPercent: number | null;
    maxDcDeltaPercent: number | null;
    maxAbsoluteDeltaPercent: number | null;
    maxAbsoluteDeltaTlPerKwh: number;
  };
}

export interface EvaluateCpoSnapshotAnomaliesInput {
  current: CpoPricingAnomalySnapshotInput;
  historicalSnapshots?: readonly CpoPricingAnomalySnapshotInput[];
  thresholds?: CpoAnomalyThresholds;
  thresholdOverrides?: CpoAnomalyThresholdOverrides;
  env?: Record<string, string | undefined>;
  baselineStrategy?: CpoAnomalyBaselineStrategy;
}

function round(value: number, precision = 6): number {
  return Number(value.toFixed(precision));
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function clamp01(value: number): number {
  return round(clamp(value, 0, 1), 4);
}

function normalizeText(raw: unknown): string {
  return String(raw ?? "").replace(/\s+/g, " ").trim();
}

function normalizeCpoKey(raw: unknown): string {
  return normalizeText(raw).toLowerCase();
}

function normalizeConnectorType(raw: unknown): CpoConnectorType {
  const value = normalizeText(raw).toLowerCase();
  if (value === "ac" || value === "dc") return value;
  return "other";
}

function parseNonNegativeNumber(
  overrideValue: number | undefined,
  envRaw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (overrideValue !== undefined && Number.isFinite(overrideValue) && overrideValue >= 0) {
    return round(clamp(overrideValue, min, max), 6);
  }
  if (envRaw !== undefined) {
    const trimmed = String(envRaw).trim();
    if (trimmed.length > 0) {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed) && parsed >= 0) {
        return round(clamp(parsed, min, max), 6);
      }
    }
  }
  return fallback;
}

function parsePositiveInt(
  overrideValue: number | undefined,
  envRaw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (overrideValue !== undefined && Number.isFinite(overrideValue) && overrideValue >= 1) {
    return clamp(Math.floor(overrideValue), min, max);
  }
  if (envRaw !== undefined) {
    const trimmed = String(envRaw).trim();
    if (trimmed.length > 0) {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed) && parsed >= 1) {
        return clamp(Math.floor(parsed), min, max);
      }
    }
  }
  return fallback;
}

/**
 * Resolves effective CPO pricing anomaly thresholds using precedence:
 * explicit overrides > environment variables > safe defaults.
 */
export function resolveCpoAnomalyThresholds(
  overrides: CpoAnomalyThresholdOverrides = {},
  envSource: Record<string, string | undefined> = process.env,
): CpoAnomalyThresholds {
  return {
    acDeltaPercentThreshold: parseNonNegativeNumber(
      overrides.acDeltaPercentThreshold,
      envSource[CPO_ANOMALY_ENV_KEYS.acDeltaPercentThreshold],
      DEFAULT_CPO_ANOMALY_THRESHOLDS.acDeltaPercentThreshold,
      0,
      10_000,
    ),
    dcDeltaPercentThreshold: parseNonNegativeNumber(
      overrides.dcDeltaPercentThreshold,
      envSource[CPO_ANOMALY_ENV_KEYS.dcDeltaPercentThreshold],
      DEFAULT_CPO_ANOMALY_THRESHOLDS.dcDeltaPercentThreshold,
      0,
      10_000,
    ),
    otherDeltaPercentThreshold: parseNonNegativeNumber(
      overrides.otherDeltaPercentThreshold,
      envSource[CPO_ANOMALY_ENV_KEYS.otherDeltaPercentThreshold],
      DEFAULT_CPO_ANOMALY_THRESHOLDS.otherDeltaPercentThreshold,
      0,
      10_000,
    ),
    minAbsoluteDeltaTlPerKwh: parseNonNegativeNumber(
      overrides.minAbsoluteDeltaTlPerKwh,
      envSource[CPO_ANOMALY_ENV_KEYS.minAbsoluteDeltaTlPerKwh],
      DEFAULT_CPO_ANOMALY_THRESHOLDS.minAbsoluteDeltaTlPerKwh,
      0,
      10_000,
    ),
    maxAbsoluteJumpTlPerKwh: parseNonNegativeNumber(
      overrides.maxAbsoluteJumpTlPerKwh,
      envSource[CPO_ANOMALY_ENV_KEYS.maxAbsoluteJumpTlPerKwh],
      DEFAULT_CPO_ANOMALY_THRESHOLDS.maxAbsoluteJumpTlPerKwh,
      0,
      10_000,
    ),
    minConfidenceFloor: parseNonNegativeNumber(
      overrides.minConfidenceFloor,
      envSource[CPO_ANOMALY_ENV_KEYS.minConfidenceFloor],
      DEFAULT_CPO_ANOMALY_THRESHOLDS.minConfidenceFloor,
      0,
      1,
    ),
    historyWindowSize: parsePositiveInt(
      overrides.historyWindowSize,
      envSource[CPO_ANOMALY_ENV_KEYS.historyWindowSize],
      DEFAULT_CPO_ANOMALY_THRESHOLDS.historyWindowSize,
      1,
      100,
    ),
  };
}

/**
 * Derives snapshot confidence deterministically when an explicit score is not supplied.
 */
export function deriveSnapshotConfidence(
  snapshot: Pick<
    CpoPricingAnomalySnapshotInput,
    "confidence" | "sourceType" | "lines" | "warnings" | "invariantViolations"
  >,
): { confidence: number; source: "explicit" | "derived" } {
  if (
    snapshot.confidence !== undefined
    && snapshot.confidence !== null
    && Number.isFinite(Number(snapshot.confidence))
  ) {
    return {
      confidence: clamp01(Number(snapshot.confidence)),
      source: "explicit",
    };
  }

  let score = 1.0;
  if (snapshot.sourceType === "aggregator") {
    score -= 0.2;
  }
  const lines = Array.isArray(snapshot.lines) ? snapshot.lines : [];
  const validLines = lines.filter(
    (item) => Number.isFinite(Number(item?.unitPriceTlPerKwh)) && Number(item?.unitPriceTlPerKwh) > 0,
  );
  if (validLines.length === 0) {
    score -= 0.5;
  }

  const warnings = Array.isArray(snapshot.warnings)
    ? snapshot.warnings.filter((item) => normalizeText(item).length > 0)
    : [];
  score -= Math.min(0.45, warnings.length * 0.15);

  const violations = Array.isArray(snapshot.invariantViolations) ? snapshot.invariantViolations : [];
  for (const violation of violations) {
    score -= violation.severity === "error" ? 0.25 : 0.1;
  }

  return {
    confidence: clamp01(score),
    source: "derived",
  };
}

function buildLineKey(line: Pick<CpoPricingAnomalyLineInput, "categoryName" | "tariffCode" | "connectorLabel">): string {
  return `${normalizeText(line.categoryName).toLowerCase()}|${normalizeText(line.tariffCode).toUpperCase()}|${normalizeText(
    line.connectorLabel,
  ).toLowerCase()}`;
}

function parseEpoch(iso: string | null | undefined): number {
  const parsed = Date.parse(String(iso ?? ""));
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

function computeMedian(values: readonly number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return round(sorted[middle]);
  }
  return round((sorted[middle - 1] + sorted[middle]) / 2);
}

function percentThresholdForConnector(
  connectorType: CpoConnectorType,
  thresholds: CpoAnomalyThresholds,
): number {
  if (connectorType === "ac") return thresholds.acDeltaPercentThreshold;
  if (connectorType === "dc") return thresholds.dcDeltaPercentThreshold;
  return thresholds.otherDeltaPercentThreshold;
}

function percentAnomalyCodeForConnector(connectorType: CpoConnectorType): CpoAnomalyReasonCode {
  if (connectorType === "ac") return "AC_PRICE_DELTA_EXCEEDED";
  if (connectorType === "dc") return "DC_PRICE_DELTA_EXCEEDED";
  return "OTHER_PRICE_DELTA_EXCEEDED";
}

function selectRelevantHistory(
  current: CpoPricingAnomalySnapshotInput,
  historicalSnapshots: readonly CpoPricingAnomalySnapshotInput[],
  historyWindowSize: number,
): CpoPricingAnomalySnapshotInput[] {
  const currentCpoKey = normalizeCpoKey(current.cpoKey);
  const currentSnapshotId = normalizeText(current.snapshotId);
  const currentEpoch = parseEpoch(current.fetchedAt);

  return historicalSnapshots
    .filter((candidate) => {
      if (!candidate) return false;
      const candidateCpoKey = normalizeCpoKey(candidate.cpoKey);
      if (currentCpoKey && candidateCpoKey && candidateCpoKey !== currentCpoKey) {
        return false;
      }
      const candidateId = normalizeText(candidate.snapshotId);
      if (currentSnapshotId && candidateId && candidateId === currentSnapshotId) {
        return false;
      }
      const candidateEpoch = parseEpoch(candidate.fetchedAt);
      if (
        Number.isFinite(currentEpoch)
        && Number.isFinite(candidateEpoch)
        && candidateEpoch > currentEpoch
      ) {
        return false;
      }
      return true;
    })
    .slice()
    .sort((left, right) => {
      const rightEpoch = parseEpoch(right.fetchedAt);
      const leftEpoch = parseEpoch(left.fetchedAt);
      if (rightEpoch !== leftEpoch) {
        return rightEpoch > leftEpoch ? 1 : -1;
      }
      return normalizeText(right.snapshotId).localeCompare(normalizeText(left.snapshotId));
    })
    .slice(0, historyWindowSize);
}

/**
 * Evaluates a CPO pricing snapshot deterministically against bounded historical snapshots
 * and configured AC/DC delta, absolute jump guard, and minimum confidence floor thresholds.
 */
export function evaluateCpoSnapshotAnomalies(
  input: EvaluateCpoSnapshotAnomaliesInput,
): CpoSnapshotAnomalyEvaluation {
  const thresholds = input.thresholds
    ? resolveCpoAnomalyThresholds(input.thresholds, {})
    : resolveCpoAnomalyThresholds(input.thresholdOverrides, input.env);
  const baselineStrategy: CpoAnomalyBaselineStrategy = input.baselineStrategy === "median" ? "median" : "latest";
  const current = input.current;
  const cpoKey = normalizeCpoKey(current.cpoKey);
  const snapshotId = normalizeText(current.snapshotId) || null;
  const orderedHistory = selectRelevantHistory(
    current,
    Array.isArray(input.historicalSnapshots) ? input.historicalSnapshots : [],
    thresholds.historyWindowSize,
  );
  const latestBaseline = orderedHistory[0] ?? null;

  const latestPricesByKey = new Map<string, number>();
  const historicalPricesByKey = new Map<string, number[]>();

  orderedHistory.forEach((snapshot, snapshotIndex) => {
    for (const line of snapshot.lines ?? []) {
      const price = Number(line.unitPriceTlPerKwh);
      if (!Number.isFinite(price) || price <= 0) continue;
      const key = buildLineKey(line);
      if (snapshotIndex === 0 && !latestPricesByKey.has(key)) {
        latestPricesByKey.set(key, price);
      }
      const bucket = historicalPricesByKey.get(key);
      if (bucket) {
        bucket.push(price);
      } else {
        historicalPricesByKey.set(key, [price]);
      }
    }
  });

  const currentLinesByKey = new Map<string, CpoPricingAnomalyLineInput>();
  for (const line of current.lines ?? []) {
    const price = Number(line.unitPriceTlPerKwh);
    if (!Number.isFinite(price) || price <= 0) continue;
    currentLinesByKey.set(buildLineKey(line), {
      ...line,
      connectorType: normalizeConnectorType(line.connectorType),
      unitPriceTlPerKwh: price,
    });
  }

  const lineEvaluations: CpoLineAnomalyEvaluation[] = [];
  const reasons: CpoAnomalyReason[] = [];

  let comparedLines = 0;
  let unmatchedCurrentLines = 0;
  let alertLineCount = 0;
  let guardedByMinAbsoluteCount = 0;
  let maxAcDeltaPercent: number | null = null;
  let maxDcDeltaPercent: number | null = null;
  let maxAbsoluteDeltaPercent: number | null = null;
  let maxAbsoluteDeltaTlPerKwh = 0;

  const sortedLineKeys = [...currentLinesByKey.keys()].sort((left, right) => left.localeCompare(right));
  for (const key of sortedLineKeys) {
    const line = currentLinesByKey.get(key)!;
    const historicalPrices = historicalPricesByKey.get(key) ?? [];
    const historicalMedianTlPerKwh = computeMedian(historicalPrices);
    const baselinePriceTlPerKwh =
      baselineStrategy === "median"
        ? historicalMedianTlPerKwh
        : latestPricesByKey.get(key) ?? null;

    const pctThreshold = percentThresholdForConnector(line.connectorType, thresholds);

    if (baselinePriceTlPerKwh === null || baselinePriceTlPerKwh <= 0) {
      unmatchedCurrentLines += 1;
      lineEvaluations.push({
        lineKey: key,
        categoryName: line.categoryName,
        tariffCode: line.tariffCode,
        connectorLabel: line.connectorLabel,
        connectorType: line.connectorType,
        baselinePriceTlPerKwh: null,
        currentPriceTlPerKwh: round(line.unitPriceTlPerKwh),
        historicalMedianTlPerKwh,
        deltaAmountTlPerKwh: null,
        absoluteDeltaTlPerKwh: null,
        deltaPercent: null,
        absoluteDeltaPercent: null,
        percentThresholdApplied: pctThreshold,
        exceedsPercentThreshold: false,
        exceedsAbsoluteJumpGuard: false,
        guardedByMinAbsoluteDelta: false,
        alertReasons: [],
      });
      continue;
    }

    comparedLines += 1;
    const deltaAmountTlPerKwh = round(line.unitPriceTlPerKwh - baselinePriceTlPerKwh);
    const absoluteDeltaTlPerKwh = round(Math.abs(deltaAmountTlPerKwh));
    const deltaPercent = round((deltaAmountTlPerKwh / baselinePriceTlPerKwh) * 100);
    const absoluteDeltaPercent = round(Math.abs(deltaPercent));

    maxAbsoluteDeltaTlPerKwh = Math.max(maxAbsoluteDeltaTlPerKwh, absoluteDeltaTlPerKwh);
    maxAbsoluteDeltaPercent = maxAbsoluteDeltaPercent === null
      ? absoluteDeltaPercent
      : Math.max(maxAbsoluteDeltaPercent, absoluteDeltaPercent);
    if (line.connectorType === "ac") {
      maxAcDeltaPercent = maxAcDeltaPercent === null ? absoluteDeltaPercent : Math.max(maxAcDeltaPercent, absoluteDeltaPercent);
    } else if (line.connectorType === "dc") {
      maxDcDeltaPercent = maxDcDeltaPercent === null ? absoluteDeltaPercent : Math.max(maxDcDeltaPercent, absoluteDeltaPercent);
    }

    const percentExceeded = pctThreshold > 0 && absoluteDeltaPercent >= pctThreshold;
    const passesNoiseFloor = absoluteDeltaTlPerKwh >= thresholds.minAbsoluteDeltaTlPerKwh;
    const exceedsPercentThreshold = percentExceeded && passesNoiseFloor;
    const guardedByMinAbsoluteDelta = percentExceeded && !passesNoiseFloor;
    const exceedsAbsoluteJumpGuard =
      thresholds.maxAbsoluteJumpTlPerKwh > 0
      && absoluteDeltaTlPerKwh >= thresholds.maxAbsoluteJumpTlPerKwh;

    if (guardedByMinAbsoluteDelta) {
      guardedByMinAbsoluteCount += 1;
    }

    const alertReasons: CpoAnomalyReasonCode[] = [];
    if (exceedsPercentThreshold) {
      const code = percentAnomalyCodeForConnector(line.connectorType);
      alertReasons.push(code);
      reasons.push({
        code,
        severity: "alert",
        connectorType: line.connectorType,
        tariffCode: line.tariffCode,
        connectorLabel: line.connectorLabel,
        metric: "absoluteDeltaPercent",
        observed: absoluteDeltaPercent,
        threshold: pctThreshold,
        message: `${line.connectorType.toUpperCase()} tariff ${line.tariffCode} changed by ${deltaPercent.toFixed(
          2,
        )}% (${deltaAmountTlPerKwh >= 0 ? "+" : ""}${deltaAmountTlPerKwh.toFixed(2)} TL/kWh), exceeding ${pctThreshold}% threshold.`,
      });
    }

    if (exceedsAbsoluteJumpGuard) {
      alertReasons.push("ABSOLUTE_JUMP_EXCEEDED");
      reasons.push({
        code: "ABSOLUTE_JUMP_EXCEEDED",
        severity: "alert",
        connectorType: line.connectorType,
        tariffCode: line.tariffCode,
        connectorLabel: line.connectorLabel,
        metric: "absoluteDeltaTlPerKwh",
        observed: absoluteDeltaTlPerKwh,
        threshold: thresholds.maxAbsoluteJumpTlPerKwh,
        message: `${line.connectorType.toUpperCase()} tariff ${line.tariffCode} jumped by ${absoluteDeltaTlPerKwh.toFixed(
          2,
        )} TL/kWh (${baselinePriceTlPerKwh.toFixed(2)} -> ${line.unitPriceTlPerKwh.toFixed(2)}), exceeding ${thresholds.maxAbsoluteJumpTlPerKwh.toFixed(
          2,
        )} TL/kWh absolute jump guard.`,
      });
    }

    if (alertReasons.length > 0) {
      alertLineCount += 1;
    }

    lineEvaluations.push({
      lineKey: key,
      categoryName: line.categoryName,
      tariffCode: line.tariffCode,
      connectorLabel: line.connectorLabel,
      connectorType: line.connectorType,
      baselinePriceTlPerKwh: round(baselinePriceTlPerKwh),
      currentPriceTlPerKwh: round(line.unitPriceTlPerKwh),
      historicalMedianTlPerKwh,
      deltaAmountTlPerKwh,
      absoluteDeltaTlPerKwh,
      deltaPercent,
      absoluteDeltaPercent,
      percentThresholdApplied: pctThreshold,
      exceedsPercentThreshold,
      exceedsAbsoluteJumpGuard,
      guardedByMinAbsoluteDelta,
      alertReasons,
    });
  }

  const { confidence, source: confidenceSource } = deriveSnapshotConfidence(current);
  const lowConfidenceReview = confidence < thresholds.minConfidenceFloor;
  if (lowConfidenceReview) {
    reasons.push({
      code: "LOW_CONFIDENCE",
      severity: "review",
      connectorType: null,
      tariffCode: null,
      connectorLabel: null,
      metric: "confidence",
      observed: confidence,
      threshold: thresholds.minConfidenceFloor,
      message: `Snapshot confidence ${confidence.toFixed(2)} is below minimum confidence floor ${thresholds.minConfidenceFloor.toFixed(
        2,
      )}.`,
    });
  }

  if (currentLinesByKey.size === 0) {
    reasons.push({
      code: "EMPTY_TARIFF_SNAPSHOT",
      severity: "review",
      connectorType: null,
      tariffCode: null,
      connectorLabel: null,
      metric: "lineCount",
      observed: 0,
      threshold: 1,
      message: "Current pricing snapshot contains zero valid tariff lines and requires operator review.",
    });
  }

  reasons.sort((left, right) => {
    if (left.severity !== right.severity) return left.severity === "alert" ? -1 : 1;
    const codeDiff = left.code.localeCompare(right.code);
    if (codeDiff !== 0) return codeDiff;
    const tariffDiff = String(left.tariffCode ?? "").localeCompare(String(right.tariffCode ?? ""));
    if (tariffDiff !== 0) return tariffDiff;
    return String(left.connectorLabel ?? "").localeCompare(String(right.connectorLabel ?? ""));
  });

  const alertTriggered = reasons.some((reason) => reason.severity === "alert");
  const reviewRequired = reasons.some((reason) => reason.severity === "review");
  const status: CpoAnomalyDecisionStatus = alertTriggered
    ? "alert"
    : reviewRequired
      ? "review"
      : "ok";

  return {
    cpoKey,
    snapshotId,
    baselineSnapshotId: normalizeText(latestBaseline?.snapshotId) || null,
    baselineStrategy,
    historicalSnapshotCount: orderedHistory.length,
    status,
    alertTriggered,
    reviewRequired,
    lowConfidenceReview,
    confidence,
    confidenceSource,
    thresholds,
    reasons,
    lineEvaluations,
    summary: {
      comparedLines,
      unmatchedCurrentLines,
      alertLineCount,
      guardedByMinAbsoluteCount,
      maxAcDeltaPercent,
      maxDcDeltaPercent,
      maxAbsoluteDeltaPercent,
      maxAbsoluteDeltaTlPerKwh: round(maxAbsoluteDeltaTlPerKwh),
    },
  };
}

/**
 * Converts a live `CpoPricingReviewResult` into an anomaly-evaluation snapshot input.
 */
export function reviewResultToCpoAnomalySnapshot(
  review: CpoPricingReviewResult,
  extra: {
    snapshotId?: string | null;
    confidence?: number | null;
    invariantViolations?: readonly CpoInvariantViolation[];
  } = {},
): CpoPricingAnomalySnapshotInput {
  return {
    snapshotId: extra.snapshotId ?? null,
    cpoKey: review.cpoKey,
    sourceType: review.sourceType,
    fetchedAt: review.fetchedAt,
    confidence: extra.confidence ?? null,
    lines: review.lines ?? [],
    warnings: review.warnings ?? [],
    invariantViolations: extra.invariantViolations ?? [],
  };
}

/**
 * Converts a persisted `CpoHistoryEntry` into an anomaly-evaluation snapshot input.
 */
export function historyEntryToCpoAnomalySnapshot(
  entry: CpoHistoryEntry,
  extra: { confidence?: number | null } = {},
): CpoPricingAnomalySnapshotInput {
  return {
    snapshotId: entry.pricingSnapshot.id,
    cpoKey: entry.pricingSnapshot.cpoKey,
    sourceType: entry.pricingSnapshot.sourceType,
    fetchedAt: entry.pricingSnapshot.fetchedAt,
    confidence: extra.confidence ?? null,
    lines: entry.pricingLines ?? [],
    warnings: entry.reviewEvent?.warnings ?? [],
    invariantViolations: entry.reviewEvent?.invariantViolations ?? [],
  };
}
