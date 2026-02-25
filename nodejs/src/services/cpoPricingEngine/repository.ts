import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { env } from "../../config/env.js";
import type { CpoPolicyClause, CpoPolicyClauseKey, CpoPricingReviewResult } from "../cpoPricing/types.js";
import { comparePricingLines } from "./comparison.js";
import { flattenPolicyClauses } from "./invariants.js";
import type {
  CpoChangeNotificationCollectionItem,
  CpoHistoryEntry,
  CpoInvariantViolation,
  CpoLatestView,
  CpoPricingProductCollectionItem,
  CpoSourceConfigCollectionItem,
  CpoSourceConfigSeedItem,
  CpoSourceConfigListFilters,
  CpoSourceConfigUpsertInput,
  CpoPriceChangeLine,
  CpoPriceComparisonCollectionItem,
  CpoPriceComparisonLineCollectionItem,
  CpoPricingComparisonResult,
  CpoPolicyClauseCollectionItem,
  CpoPolicySnapshotCollectionItem,
  CpoPricingEngineCollections,
  CpoPricingEngineDatabase,
  CpoPricingEngineStats,
  CpoPricingIngestResult,
  CpoPricingSnapshotCollectionItem,
  CpoRegistryCollectionItem,
  CpoRegistrySummary,
  CpoReviewEventCollectionItem,
  CpoSchemaDescriptor,
  CpoTenantPipelineSourceSummary,
} from "./types.js";

function safeArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

function nowIso(): string {
  return new Date().toISOString();
}

function normalizeText(raw: string): string {
  return String(raw || "")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeCpoKey(raw: string): string {
  return normalizeText(raw).toLowerCase();
}

function toScraperTenantId(cpoKeyRaw: string): string {
  return normalizeCpoKey(cpoKeyRaw) || "unknown";
}

function normalizeSourceType(raw: unknown): "official" | "aggregator" {
  const value = normalizeText(String(raw || "")).toLowerCase();
  return value === "aggregator" ? "aggregator" : "official";
}

function normalizeLegalNameShort(raw: unknown): string | null {
  const value = normalizeText(String(raw || ""));
  return value || null;
}

function normalizeConnectorType(raw: unknown): "ac" | "dc" | "other" {
  const value = normalizeText(String(raw || "")).toLowerCase();
  if (value === "ac" || value === "dc") return value;
  return "other";
}

function normalizeIdentifierPart(raw: string): string {
  const text = normalizeText(raw)
    .toLocaleLowerCase("tr")
    .replace(/ç/g, "c")
    .replace(/ğ/g, "g")
    .replace(/ı/g, "i")
    .replace(/ö/g, "o")
    .replace(/ş/g, "s")
    .replace(/ü/g, "u");
  const compact = text.replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return compact || "product";
}

function powerBandLabel(min: number | null, max: number | null): string | null {
  const hasMin = min !== null && min !== undefined && Number.isFinite(Number(min));
  const hasMax = max !== null && max !== undefined && Number.isFinite(Number(max));
  const minNum = hasMin ? Number(min) : null;
  const maxNum = hasMax ? Number(max) : null;
  if (minNum !== null && maxNum !== null) {
    if (minNum === maxNum) return `${minNum} kW`;
    return `${minNum}-${maxNum} kW`;
  }
  if (maxNum !== null) return `<=${maxNum} kW`;
  if (minNum !== null) return `>=${minNum} kW`;
  return null;
}

function selectProductNameFromLine(line: {
  connectorLabel?: unknown;
  tariffCode?: unknown;
  categoryName?: unknown;
  connectorType?: unknown;
  unitPriceTlPerKwh?: unknown;
}): string {
  const connectorLabel = normalizeText(String(line.connectorLabel || ""));
  const tariffCode = normalizeText(String(line.tariffCode || ""));
  const categoryName = normalizeText(String(line.categoryName || ""));
  if (connectorLabel) return connectorLabel;
  if (tariffCode) return tariffCode;
  if (categoryName) return categoryName;
  const connectorType = normalizeConnectorType(line.connectorType);
  const price = Number(line.unitPriceTlPerKwh);
  if (Number.isFinite(price) && price > 0) {
    return `${connectorType.toUpperCase()} ${price.toFixed(2)} TL/kWh`;
  }
  return connectorType.toUpperCase();
}

function selectProductCategoryFromLine(
  line: {
    categoryName?: unknown;
    tariffCode?: unknown;
    powerKwMin?: unknown;
    powerKwMax?: unknown;
    connectorType?: unknown;
  },
  productName: string,
): string {
  const productNameNormalized = normalizeText(productName).toLowerCase();
  const candidates = [
    normalizeText(String(line.tariffCode || "")),
    normalizeText(String(line.categoryName || "")),
    powerBandLabel(Number(line.powerKwMin ?? NaN), Number(line.powerKwMax ?? NaN)),
  ]
    .map((item) => normalizeText(String(item || "")))
    .filter(Boolean);
  for (const candidate of candidates) {
    if (candidate.toLowerCase() !== productNameNormalized) {
      return candidate;
    }
  }
  const fallbackCategory = normalizeText(String(line.categoryName || ""));
  if (fallbackCategory) return fallbackCategory;
  return normalizeConnectorType(line.connectorType).toUpperCase();
}

function selectProductDescriptionFromLine(
  line: {
    connectorLabel?: unknown;
    tariffCode?: unknown;
    powerKwMin?: unknown;
    powerKwMax?: unknown;
  },
  productName: string,
  productCategory: string,
): string | null {
  const productNameNormalized = normalizeText(productName).toLowerCase();
  const productCategoryNormalized = normalizeText(productCategory).toLowerCase();
  const parts: string[] = [];
  const connectorLabel = normalizeText(String(line.connectorLabel || ""));
  const tariffCode = normalizeText(String(line.tariffCode || ""));
  const powerBand = powerBandLabel(
    Number(line.powerKwMin ?? NaN),
    Number(line.powerKwMax ?? NaN),
  );

  if (connectorLabel) {
    const normalized = connectorLabel.toLowerCase();
    if (normalized !== productNameNormalized && normalized !== productCategoryNormalized) {
      parts.push(connectorLabel);
    }
  }
  if (tariffCode) {
    const normalized = tariffCode.toLowerCase();
    if (normalized !== productNameNormalized && normalized !== productCategoryNormalized) {
      parts.push(`Tarife: ${tariffCode}`);
    }
  }
  if (powerBand) {
    const normalized = powerBand.toLowerCase();
    if (normalized !== productNameNormalized && normalized !== productCategoryNormalized) {
      parts.push(`Güç: ${powerBand}`);
    }
  }
  if (parts.length === 0) return null;
  return parts.join(" | ");
}

function createPricingProductId(cpoKeyRaw: string, productNameRaw: string): string {
  const cpoPart = normalizeIdentifierPart(cpoKeyRaw);
  const productPart = normalizeIdentifierPart(productNameRaw);
  return `${cpoPart}_${productPart}`;
}

function derivePricingProductFromLine(
  cpoKeyRaw: string,
  line: {
    categoryName?: unknown;
    tariffCode?: unknown;
    connectorLabel?: unknown;
    connectorType?: unknown;
    powerKwMin?: unknown;
    powerKwMax?: unknown;
    unitPriceTlPerKwh?: unknown;
  },
  now = nowIso(),
): CpoPricingProductCollectionItem {
  const cpoKey = normalizeCpoKey(cpoKeyRaw);
  const productName = selectProductNameFromLine(line);
  const productCategory = selectProductCategoryFromLine(line, productName);
  const productDescription = selectProductDescriptionFromLine(line, productName, productCategory);
  return {
    id: createPricingProductId(cpoKey, productName),
    cpoKey,
    productName,
    productCategory,
    productDescription,
    connectorType: normalizeConnectorType(line.connectorType),
    createdAt: now,
    updatedAt: now,
  };
}

function normalizePricingProductItems(value: unknown): CpoPricingProductCollectionItem[] {
  const items = safeArray<Record<string, unknown>>(value);
  return items
    .map((item) => {
      const cpoKey = normalizeCpoKey(String(item.cpoKey || ""));
      const productName = normalizeText(String(item.productName || ""));
      if (!cpoKey || !productName) return null;
      const id = normalizeText(String(item.id || "")) || createPricingProductId(cpoKey, productName);
      return {
        id,
        cpoKey,
        productName,
        productCategory: normalizeText(String(item.productCategory || "")) || productName,
        productDescription: normalizeText(String(item.productDescription || "")) || null,
        connectorType: normalizeConnectorType(item.connectorType),
        createdAt: normalizeText(String(item.createdAt || "")) || nowIso(),
        updatedAt: normalizeText(String(item.updatedAt || "")) || nowIso(),
      } satisfies CpoPricingProductCollectionItem;
    })
    .filter((item): item is CpoPricingProductCollectionItem => item !== null);
}

function normalizePricingLineItems(value: unknown): CpoPricingEngineCollections["pricingLines"] {
  const items = safeArray<Record<string, unknown>>(value);
  return items
    .map((item) => {
      const cpoKey = normalizeCpoKey(String(item.cpoKey || ""));
      const pricingSnapshotId = normalizeText(String(item.pricingSnapshotId || ""));
      if (!cpoKey || !pricingSnapshotId) return null;
      const derivedProduct = derivePricingProductFromLine(cpoKey, item);
      const unitPrice = Number(item.unitPriceTlPerKwh);
      const powerKwMinRaw =
        item.powerKwMin === null || item.powerKwMin === undefined || item.powerKwMin === ""
          ? null
          : Number(item.powerKwMin);
      const powerKwMaxRaw =
        item.powerKwMax === null || item.powerKwMax === undefined || item.powerKwMax === ""
          ? null
          : Number(item.powerKwMax);
      return {
        id: normalizeText(String(item.id || "")) || `${pricingSnapshotId}_line_${crypto.randomUUID().slice(0, 8)}`,
        cpoKey,
        pricingSnapshotId,
        productId: normalizeText(String(item.productId || "")) || derivedProduct.id,
        categoryName: normalizeText(String(item.categoryName || "")),
        tariffCode: normalizeText(String(item.tariffCode || "")),
        connectorLabel: normalizeText(String(item.connectorLabel || "")),
        connectorType: normalizeConnectorType(item.connectorType),
        unitPriceTlPerKwh: Number.isFinite(unitPrice) ? unitPrice : 0,
        powerKwMin: powerKwMinRaw !== null && Number.isFinite(powerKwMinRaw) ? powerKwMinRaw : null,
        powerKwMax: powerKwMaxRaw !== null && Number.isFinite(powerKwMaxRaw) ? powerKwMaxRaw : null,
        currency: "TRY" as const,
        unit: "TL/kWh" as const,
      };
    })
    .filter((item): item is CpoPricingEngineCollections["pricingLines"][number] => item !== null);
}

function normalizeSourceConfigItems(value: unknown): CpoSourceConfigCollectionItem[] {
  const items = safeArray<Record<string, unknown>>(value);
  return items
    .map((item) => {
      const cpoKey = normalizeCpoKey(String(item.cpoKey || ""));
      if (!cpoKey) return null;
      const cpoName = normalizeText(String(item.cpoName || "")) || cpoKey.toUpperCase();
      return {
        id: normalizeText(String(item.id || "")) || createSourceConfigId(cpoKey),
        cpoKey,
        cpoName,
        legalNameShort: normalizeLegalNameShort(item.legalNameShort),
        tenantId: toScraperTenantId(cpoKey),
        enabled: Boolean(item.enabled),
        priority: normalizePriority(item.priority, 100),
        scraperKey: normalizeCpoKey(String(item.scraperKey || cpoKey)) || cpoKey,
        sourceType: normalizeSourceType(item.sourceType || "official"),
        targetUrlHint: normalizeText(String(item.targetUrlHint || "")) || null,
        lastRunAt: normalizeText(String(item.lastRunAt || "")) || null,
        lastRunStatus: normalizeText(String(item.lastRunStatus || "")) as
          | "success"
          | "partial"
          | "failed"
          | null,
        lastRunMessage: normalizeText(String(item.lastRunMessage || "")) || null,
        createdAt: normalizeText(String(item.createdAt || "")) || nowIso(),
        updatedAt: normalizeText(String(item.updatedAt || "")) || nowIso(),
      } satisfies CpoSourceConfigCollectionItem;
    })
    .filter((item): item is CpoSourceConfigCollectionItem => item !== null);
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => stableValue(item));
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
    const output: Record<string, unknown> = {};
    for (const [key, item] of entries) {
      output[key] = stableValue(item);
    }
    return output;
  }
  return value;
}

function fingerprint(value: unknown): string {
  const stable = JSON.stringify(stableValue(value));
  return crypto.createHash("sha256").update(stable).digest("hex");
}

function shortHash(value: string): string {
  return value.slice(0, 12);
}

function createPolicyClauseRows(
  cpoKey: string,
  policySnapshotId: string,
  clauses: Array<{ clauseKey: CpoPolicyClauseKey; clause: CpoPolicyClause }>,
): CpoPolicyClauseCollectionItem[] {
  return clauses.map((entry, index) => ({
    id: `${policySnapshotId}_clause_${String(index + 1).padStart(2, "0")}`,
    cpoKey,
    policySnapshotId,
    clauseKey: entry.clauseKey,
    key: entry.clause.key,
    title: entry.clause.title,
    text: entry.clause.text,
    attributes: entry.clause.attributes || {},
  }));
}

function createDefaultCollections(): CpoPricingEngineCollections {
  return {
    cpoSourceConfigs: [],
    cpoRegistry: [],
    pricingSnapshots: [],
    pricingProducts: [],
    pricingLines: [],
    policySnapshots: [],
    policyClauses: [],
    reviewEvents: [],
    priceComparisons: [],
    comparisonLines: [],
    notifications: [],
  };
}

function createEmptyDatabase(): CpoPricingEngineDatabase {
  const now = nowIso();
  return {
    schemaVersion: 2,
    schemaName: "cpo_pricing_engine/v2",
    normalizationModel: "3NF-inspired",
    createdAt: now,
    updatedAt: now,
    collections: createDefaultCollections(),
  };
}

function normalizeCollections(raw: unknown): CpoPricingEngineCollections {
  const source = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return {
    cpoSourceConfigs: normalizeSourceConfigItems(source.cpoSourceConfigs),
    cpoRegistry: safeArray<CpoRegistryCollectionItem>(source.cpoRegistry),
    pricingSnapshots: safeArray<CpoPricingSnapshotCollectionItem>(source.pricingSnapshots),
    pricingProducts: normalizePricingProductItems(source.pricingProducts),
    pricingLines: normalizePricingLineItems(source.pricingLines),
    policySnapshots: safeArray<CpoPolicySnapshotCollectionItem>(source.policySnapshots),
    policyClauses: safeArray<CpoPolicyClauseCollectionItem>(source.policyClauses),
    reviewEvents: safeArray<CpoReviewEventCollectionItem>(source.reviewEvents),
    priceComparisons: safeArray<CpoPriceComparisonCollectionItem>(source.priceComparisons),
    comparisonLines: safeArray<CpoPriceComparisonLineCollectionItem>(source.comparisonLines),
    notifications: safeArray<CpoChangeNotificationCollectionItem>(source.notifications),
  };
}

function normalizeDatabase(raw: unknown): CpoPricingEngineDatabase {
  if (!raw || typeof raw !== "object") {
    return createEmptyDatabase();
  }
  const parsed = raw as Record<string, unknown>;
  const schemaVersion = Number(parsed.schemaVersion || 2);
  const createdAt = normalizeText(String(parsed.createdAt || "")) || nowIso();
  const updatedAt = normalizeText(String(parsed.updatedAt || "")) || nowIso();
  return {
    schemaVersion: Number.isFinite(schemaVersion) && schemaVersion > 1 ? schemaVersion : 2,
    schemaName: "cpo_pricing_engine/v2",
    normalizationModel: "3NF-inspired",
    createdAt,
    updatedAt,
    collections: normalizeCollections(parsed.collections),
  };
}

function backfillPricingProductsAndLineProductIds(database: CpoPricingEngineDatabase): boolean {
  const collections = database.collections;
  const productMap = new Map(collections.pricingProducts.map((item) => [item.id, item]));
  let changed = false;
  const now = nowIso();

  for (const line of collections.pricingLines) {
    const derived = derivePricingProductFromLine(line.cpoKey, line, now);
    if (line.productId !== derived.id) {
      line.productId = derived.id;
      changed = true;
    }
    const existing = productMap.get(derived.id);
    if (!existing) {
      collections.pricingProducts.push(derived);
      productMap.set(derived.id, derived);
      changed = true;
      continue;
    }
    let localChanged = false;
    if (existing.cpoKey !== derived.cpoKey) {
      existing.cpoKey = derived.cpoKey;
      localChanged = true;
    }
    if (existing.productName !== derived.productName) {
      existing.productName = derived.productName;
      localChanged = true;
    }
    if (existing.productCategory !== derived.productCategory) {
      existing.productCategory = derived.productCategory;
      localChanged = true;
    }
    if (existing.productDescription !== derived.productDescription) {
      existing.productDescription = derived.productDescription;
      localChanged = true;
    }
    if (existing.connectorType !== derived.connectorType) {
      existing.connectorType = derived.connectorType;
      localChanged = true;
    }
    if (localChanged) {
      existing.updatedAt = now;
      changed = true;
    }
  }

  return changed;
}

function sortByFetchedAtDesc<T extends { fetchedAt: string; createdAt?: string }>(items: T[]): T[] {
  return [...items].sort((a, b) => {
    const left = new Date(String(a.fetchedAt || a.createdAt || 0)).getTime();
    const right = new Date(String(b.fetchedAt || b.createdAt || 0)).getTime();
    if (right !== left) return right - left;
    return String(b.createdAt || "").localeCompare(String(a.createdAt || ""));
  });
}

function sanitizeTextArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => normalizeText(String(item))).filter(Boolean);
}

function createPricingFingerprint(review: CpoPricingReviewResult): string {
  const payload = review.lines
    .map((line) => ({
      categoryName: normalizeText(line.categoryName),
      tariffCode: normalizeText(line.tariffCode).toUpperCase(),
      connectorLabel: normalizeText(line.connectorLabel),
      connectorType: line.connectorType,
      unitPriceTlPerKwh: Number(line.unitPriceTlPerKwh),
      powerKwMin: line.powerKwMin,
      powerKwMax: line.powerKwMax,
      currency: line.currency,
      unit: line.unit,
    }))
    .sort((a, b) => `${a.categoryName}|${a.tariffCode}`.localeCompare(`${b.categoryName}|${b.tariffCode}`));
  return fingerprint(payload);
}

function createPolicyFingerprint(review: CpoPricingReviewResult): string {
  const payload = flattenPolicyClauses(review.policy)
    .map(({ clauseKey, clause }) => ({
      clauseKey,
      key: clause.key,
      title: normalizeText(clause.title),
      text: normalizeText(clause.text),
      attributes: stableValue(clause.attributes || {}),
    }))
    .sort((a, b) => `${a.clauseKey}|${a.title}|${a.text}`.localeCompare(`${b.clauseKey}|${b.title}|${b.text}`));
  return fingerprint(payload);
}

function createReviewEventId(cpoKey: string): string {
  return `review_${normalizeCpoKey(cpoKey)}_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`;
}

function createComparisonId(cpoKey: string): string {
  return `comparison_${normalizeCpoKey(cpoKey)}_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`;
}

function createNotificationId(cpoKey: string): string {
  return `notification_${normalizeCpoKey(cpoKey)}_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`;
}

function pricingSnapshotId(cpoKey: string, pricingFingerprint: string): string {
  return `pricing_${normalizeCpoKey(cpoKey)}_${shortHash(pricingFingerprint)}`;
}

function policySnapshotId(cpoKey: string, policyFingerprint: string): string {
  return `policy_${normalizeCpoKey(cpoKey)}_${shortHash(policyFingerprint)}`;
}

function summarizeLineChanges(lineChanges: CpoPriceChangeLine[]) {
  const increasedLinesCount = lineChanges.filter((line) => line.changeType === "increase").length;
  const decreasedLinesCount = lineChanges.filter((line) => line.changeType === "decrease").length;
  const addedLinesCount = lineChanges.filter((line) => line.changeType === "added").length;
  const removedLinesCount = lineChanges.filter((line) => line.changeType === "removed").length;
  const unchangedLinesCount = lineChanges.filter((line) => line.changeType === "unchanged").length;
  const changedLinesCount = increasedLinesCount + decreasedLinesCount + addedLinesCount + removedLinesCount;
  const maxAbsoluteDeltaTlPerKwh = lineChanges.reduce((acc, line) => Math.max(acc, line.absoluteDeltaTlPerKwh), 0);
  const maxAbsoluteDeltaPercent = lineChanges.reduce<number | null>((acc, line) => {
    if (line.absoluteDeltaPercent === null) return acc;
    if (acc === null) return line.absoluteDeltaPercent;
    return Math.max(acc, line.absoluteDeltaPercent);
  }, null);
  const netDeltaTlPerKwh = Number(
    lineChanges
      .reduce((acc, line) => acc + Number(line.deltaAmountTlPerKwh || 0), 0)
      .toFixed(6),
  );
  return {
    totalLinesCompared: lineChanges.length,
    changedLinesCount,
    increasedLinesCount,
    decreasedLinesCount,
    addedLinesCount,
    removedLinesCount,
    unchangedLinesCount,
    netDeltaTlPerKwh,
    maxAbsoluteDeltaTlPerKwh,
    maxAbsoluteDeltaPercent,
  };
}

function buildNotificationText(
  cpoName: string,
  comparison: CpoPriceComparisonCollectionItem,
): { level: "info" | "warning"; title: string; message: string } {
  const level = (comparison.maxAbsoluteDeltaPercent || 0) >= 20 ? "warning" : "info";
  const title = `${cpoName} pricing change detected`;
  const percentPart =
    comparison.maxAbsoluteDeltaPercent !== null
      ? `max % change: ${comparison.maxAbsoluteDeltaPercent.toFixed(2)}%`
      : "max % change: n/a";
  const message =
    `Changed lines=${comparison.changedLinesCount}, increased=${comparison.increasedLinesCount}, ` +
    `decreased=${comparison.decreasedLinesCount}, added=${comparison.addedLinesCount}, ` +
    `removed=${comparison.removedLinesCount}, net delta=${comparison.netDeltaTlPerKwh.toFixed(2)} TL/kWh, ${percentPart}.`;
  return { level, title, message };
}

function toLineCollectionRows(
  comparisonId: string,
  cpoKey: string,
  lines: CpoPriceChangeLine[],
): CpoPriceComparisonLineCollectionItem[] {
  return lines.map((line, index) => ({
    id: `${comparisonId}_line_${String(index + 1).padStart(3, "0")}`,
    comparisonId,
    cpoKey,
    changeType: line.changeType,
    categoryName: line.categoryName,
    tariffCode: line.tariffCode,
    connectorLabel: line.connectorLabel,
    connectorType: line.connectorType,
    oldPriceTlPerKwh: line.oldPriceTlPerKwh,
    newPriceTlPerKwh: line.newPriceTlPerKwh,
    deltaAmountTlPerKwh: line.deltaAmountTlPerKwh,
    deltaPercent: line.deltaPercent,
    absoluteDeltaTlPerKwh: line.absoluteDeltaTlPerKwh,
    absoluteDeltaPercent: line.absoluteDeltaPercent,
  }));
}

function createSourceConfigId(cpoKey: string): string {
  return `source_${normalizeCpoKey(cpoKey)}`;
}

function upsertPricingProduct(
  collections: CpoPricingEngineCollections,
  cpoKey: string,
  line: {
    categoryName?: unknown;
    tariffCode?: unknown;
    connectorLabel?: unknown;
    connectorType?: unknown;
    powerKwMin?: unknown;
    powerKwMax?: unknown;
    unitPriceTlPerKwh?: unknown;
  },
  now: string,
): CpoPricingProductCollectionItem {
  const derived = derivePricingProductFromLine(cpoKey, line, now);
  const existing = collections.pricingProducts.find((item) => item.id === derived.id);
  if (!existing) {
    collections.pricingProducts.push(derived);
    return derived;
  }
  existing.productName = derived.productName;
  existing.productCategory = derived.productCategory;
  existing.productDescription = derived.productDescription;
  existing.connectorType = derived.connectorType;
  existing.updatedAt = now;
  return existing;
}

function sortSourceConfigs(items: CpoSourceConfigCollectionItem[]): CpoSourceConfigCollectionItem[] {
  return [...items].sort((a, b) => {
    const tenantDiff = a.tenantId.localeCompare(b.tenantId, "tr");
    if (tenantDiff !== 0) return tenantDiff;
    const priorityDiff = Number(a.priority || 0) - Number(b.priority || 0);
    if (priorityDiff !== 0) return priorityDiff;
    return a.cpoName.localeCompare(b.cpoName, "tr");
  });
}

function normalizePriority(value: unknown, fallback: number): number {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(0, Math.floor(number));
}

function normalizeSourceSeed(
  input: CpoSourceConfigSeedItem,
  index: number,
): CpoSourceConfigSeedItem | null {
  const cpoKey = normalizeCpoKey(input.cpoKey);
  if (!cpoKey) return null;
  const cpoName = normalizeText(input.cpoName) || cpoKey.toUpperCase();
  const tenantId = toScraperTenantId(cpoKey);
  const scraperKey = normalizeCpoKey(input.scraperKey || cpoKey) || cpoKey;
  const sourceType = normalizeSourceType(input.sourceType || "official");
  const targetUrlHint = normalizeText(String(input.targetUrlHint || "")) || null;
  const legalNameShort = normalizeLegalNameShort(input.legalNameShort);
  return {
    cpoKey,
    cpoName,
    legalNameShort,
    tenantId,
    enabled: Boolean(input.enabled),
    priority: normalizePriority(input.priority, (index + 1) * 10),
    scraperKey,
    sourceType,
    targetUrlHint,
  };
}

export class CpoPricingNoSqlRepository {
  private readonly storagePath: string;

  constructor(filePath = env.CPO_PRICING_NOSQL_PATH) {
    this.storagePath = path.resolve(filePath);
  }

  getStoragePath(): string {
    return this.storagePath;
  }

  getSchemaDescriptor(): CpoSchemaDescriptor {
    return {
      schemaVersion: 2,
      schemaName: "cpo_pricing_engine/v2",
      normalizationModel: "3NF-inspired",
      collections: [
        {
          name: "cpoSourceConfigs",
          purpose: "UI-managed source controls for scraper targeting and enablement/disablement.",
          primaryKey: "id",
          foreignKeys: ["cpoKey -> cpoRegistry.cpoKey"],
        },
        {
          name: "cpoRegistry",
          purpose: "Master CPO records and latest snapshot pointers.",
          primaryKey: "cpoKey",
          foreignKeys: ["latestPricingSnapshotId -> pricingSnapshots.id", "latestPolicySnapshotId -> policySnapshots.id"],
        },
        {
          name: "pricingSnapshots",
          purpose: "Versioned pricing snapshots per CPO and fingerprint.",
          primaryKey: "id",
          foreignKeys: ["cpoKey -> cpoRegistry.cpoKey"],
        },
        {
          name: "pricingProducts",
          purpose: "Normalized product catalog per CPO. Product key is CPOidentifier_productname.",
          primaryKey: "id",
          foreignKeys: ["cpoKey -> cpoRegistry.cpoKey"],
        },
        {
          name: "pricingLines",
          purpose: "Normalized tariff lines per pricing snapshot and product.",
          primaryKey: "id",
          foreignKeys: [
            "pricingSnapshotId -> pricingSnapshots.id",
            "productId -> pricingProducts.id",
            "cpoKey -> cpoRegistry.cpoKey",
          ],
        },
        {
          name: "policySnapshots",
          purpose: "Versioned policy snapshots per CPO and fingerprint.",
          primaryKey: "id",
          foreignKeys: ["cpoKey -> cpoRegistry.cpoKey"],
        },
        {
          name: "policyClauses",
          purpose: "Normalized policy clauses per policy snapshot.",
          primaryKey: "id",
          foreignKeys: ["policySnapshotId -> policySnapshots.id", "cpoKey -> cpoRegistry.cpoKey"],
        },
        {
          name: "reviewEvents",
          purpose: "Review executions referencing pricing/policy snapshots and runtime notes.",
          primaryKey: "id",
          foreignKeys: [
            "cpoKey -> cpoRegistry.cpoKey",
            "pricingSnapshotId -> pricingSnapshots.id",
            "policySnapshotId -> policySnapshots.id",
          ],
        },
        {
          name: "priceComparisons",
          purpose: "Comparison results between previous and latest pricing/policy snapshots.",
          primaryKey: "id",
          foreignKeys: [
            "cpoKey -> cpoRegistry.cpoKey",
            "reviewEventId -> reviewEvents.id",
            "fromPricingSnapshotId -> pricingSnapshots.id",
            "toPricingSnapshotId -> pricingSnapshots.id",
          ],
        },
        {
          name: "comparisonLines",
          purpose: "Line-level amount and percent deltas for each comparison.",
          primaryKey: "id",
          foreignKeys: [
            "comparisonId -> priceComparisons.id",
            "cpoKey -> cpoRegistry.cpoKey",
          ],
        },
        {
          name: "notifications",
          purpose: "Change notifications created after comparison pipeline stage.",
          primaryKey: "id",
          foreignKeys: [
            "cpoKey -> cpoRegistry.cpoKey",
            "reviewEventId -> reviewEvents.id",
            "comparisonId -> priceComparisons.id",
          ],
        },
      ],
    };
  }

  private ensureStoreFile() {
    fs.mkdirSync(path.dirname(this.storagePath), { recursive: true });
    if (!fs.existsSync(this.storagePath)) {
      fs.writeFileSync(this.storagePath, JSON.stringify(createEmptyDatabase(), null, 2), "utf-8");
    }
  }

  private readDatabase(): CpoPricingEngineDatabase {
    this.ensureStoreFile();
    try {
      const raw = fs.readFileSync(this.storagePath, "utf-8");
      const parsed = JSON.parse(raw);
      const normalized = normalizeDatabase(parsed);
      if (backfillPricingProductsAndLineProductIds(normalized)) {
        this.writeDatabase(normalized);
      }
      return normalized;
    } catch {
      return createEmptyDatabase();
    }
  }

  private writeDatabase(database: CpoPricingEngineDatabase) {
    this.ensureStoreFile();
    const payload = {
      ...database,
      updatedAt: nowIso(),
    };
    fs.writeFileSync(this.storagePath, JSON.stringify(payload, null, 2), "utf-8");
  }

  getStats(): CpoPricingEngineStats {
    const db = this.readDatabase();
    return {
      storagePath: this.storagePath,
      sourceConfigCount: db.collections.cpoSourceConfigs.length,
      cpoCount: db.collections.cpoRegistry.length,
      pricingSnapshotCount: db.collections.pricingSnapshots.length,
      pricingProductCount: db.collections.pricingProducts.length,
      pricingLineCount: db.collections.pricingLines.length,
      policySnapshotCount: db.collections.policySnapshots.length,
      policyClauseCount: db.collections.policyClauses.length,
      reviewEventCount: db.collections.reviewEvents.length,
      comparisonCount: db.collections.priceComparisons.length,
      comparisonLineCount: db.collections.comparisonLines.length,
      notificationCount: db.collections.notifications.length,
      updatedAt: db.updatedAt,
    };
  }

  listCpos(): CpoRegistrySummary[] {
    const db = this.readDatabase();
    return db.collections.cpoRegistry
      .map((item) => {
        const cpoKey = item.cpoKey;
        const pricingSnapshotCount = db.collections.pricingSnapshots.filter((snapshot) => snapshot.cpoKey === cpoKey).length;
        const policySnapshotCount = db.collections.policySnapshots.filter((snapshot) => snapshot.cpoKey === cpoKey).length;
        const reviewEventCount = db.collections.reviewEvents.filter((event) => event.cpoKey === cpoKey).length;
        return {
          cpo: item,
          pricingSnapshotCount,
          policySnapshotCount,
          reviewEventCount,
        };
      })
      .sort((a, b) => a.cpo.cpoName.localeCompare(b.cpo.cpoName, "tr"));
  }

  syncSourceConfigs(seedItemsRaw: CpoSourceConfigSeedItem[]): CpoSourceConfigCollectionItem[] {
    const db = this.readDatabase();
    const collections = db.collections;
    const now = nowIso();
    const seedItems = (Array.isArray(seedItemsRaw) ? seedItemsRaw : [])
      .map((item, index) => normalizeSourceSeed(item, index))
      .filter((item): item is CpoSourceConfigSeedItem => item !== null);
    const seedMap = new Map(seedItems.map((item) => [item.cpoKey, item]));
    let changed = false;

    for (const seed of seedItems) {
      const existing = collections.cpoSourceConfigs.find((item) => item.cpoKey === seed.cpoKey);
      if (!existing) {
        collections.cpoSourceConfigs.push({
          id: createSourceConfigId(seed.cpoKey),
          cpoKey: seed.cpoKey,
          cpoName: seed.cpoName,
          legalNameShort: seed.legalNameShort,
          tenantId: seed.tenantId,
          enabled: seed.enabled,
          priority: seed.priority,
          scraperKey: seed.scraperKey,
          sourceType: seed.sourceType,
          targetUrlHint: seed.targetUrlHint,
          lastRunAt: null,
          lastRunStatus: null,
          lastRunMessage: null,
          createdAt: now,
          updatedAt: now,
        });
        changed = true;
        continue;
      }

      const shouldApplySeedEnabled =
        String(existing.updatedAt || "") === String(existing.createdAt || "")
        && existing.lastRunAt === null
        && existing.lastRunStatus === null
        && existing.lastRunMessage === null;

      let localChanged = false;
      if (existing.cpoName !== seed.cpoName) {
        existing.cpoName = seed.cpoName;
        localChanged = true;
      }
      if (existing.legalNameShort !== seed.legalNameShort) {
        existing.legalNameShort = seed.legalNameShort;
        localChanged = true;
      }
      if (existing.tenantId !== seed.tenantId) {
        existing.tenantId = seed.tenantId;
        localChanged = true;
      }
      if (existing.priority !== seed.priority) {
        existing.priority = seed.priority;
        localChanged = true;
      }
      if (existing.scraperKey !== seed.scraperKey) {
        existing.scraperKey = seed.scraperKey;
        localChanged = true;
      }
      if (existing.sourceType !== seed.sourceType) {
        existing.sourceType = seed.sourceType;
        localChanged = true;
      }
      if (existing.targetUrlHint !== seed.targetUrlHint) {
        existing.targetUrlHint = seed.targetUrlHint;
        localChanged = true;
      }
      if (shouldApplySeedEnabled && existing.enabled !== seed.enabled) {
        existing.enabled = seed.enabled;
        localChanged = true;
      }
      if (localChanged) {
        existing.updatedAt = now;
        changed = true;
      }
    }

    for (const existing of collections.cpoSourceConfigs) {
      if (!seedMap.has(existing.cpoKey)) continue;
      if (existing.tenantId !== toScraperTenantId(existing.cpoKey)) {
        existing.tenantId = toScraperTenantId(existing.cpoKey);
        existing.updatedAt = now;
        changed = true;
      }
    }

    if (changed) {
      this.writeDatabase(db);
    }

    return sortSourceConfigs(collections.cpoSourceConfigs);
  }

  ensureSourceConfigs(supportedCpoKeys: string[]): CpoSourceConfigCollectionItem[] {
    const seeds = [...new Set((supportedCpoKeys || []).map((item) => normalizeCpoKey(item)).filter(Boolean))]
      .map<CpoSourceConfigSeedItem>((cpoKey, index) => ({
        cpoKey,
        cpoName: cpoKey.toUpperCase(),
        legalNameShort: null,
        tenantId: toScraperTenantId(cpoKey),
        enabled: true,
        priority: (index + 1) * 10,
        scraperKey: cpoKey,
        sourceType: "official",
        targetUrlHint: null,
      }));
    return this.syncSourceConfigs(seeds);
  }

  listSourceConfigs(filters: CpoSourceConfigListFilters = {}): CpoSourceConfigCollectionItem[] {
    if (Array.isArray(filters.supportedCpoKeys) && filters.supportedCpoKeys.length) {
      this.ensureSourceConfigs(filters.supportedCpoKeys);
    }
    const db = this.readDatabase();
    const tenantId = normalizeText(String(filters.tenantId || ""));
    const includeDisabled = filters.includeDisabled !== false;
    const cpoKeySet = new Set((filters.cpoKeys || []).map((item) => normalizeCpoKey(item)).filter(Boolean));
    const supportedSet = new Set((filters.supportedCpoKeys || []).map((item) => normalizeCpoKey(item)).filter(Boolean));

    const items = db.collections.cpoSourceConfigs.filter((item) => {
      if (tenantId && item.tenantId !== tenantId) return false;
      if (!includeDisabled && !item.enabled) return false;
      if (cpoKeySet.size > 0 && !cpoKeySet.has(item.cpoKey)) return false;
      if (supportedSet.size > 0 && !supportedSet.has(item.cpoKey)) return false;
      return true;
    });
    return sortSourceConfigs(items);
  }

  upsertSourceConfig(cpoKeyRaw: string, input: CpoSourceConfigUpsertInput): CpoSourceConfigCollectionItem {
    const cpoKey = normalizeCpoKey(cpoKeyRaw);
    if (!cpoKey) {
      throw new Error("cpoKey is required.");
    }

    const db = this.readDatabase();
    const collections = db.collections;
    const now = nowIso();
    const existing = collections.cpoSourceConfigs.find((item) => item.cpoKey === cpoKey);
    const registry = collections.cpoRegistry.find((item) => item.cpoKey === cpoKey);

    const next: CpoSourceConfigCollectionItem = existing || {
      id: createSourceConfigId(cpoKey),
      cpoKey,
      cpoName: registry?.cpoName || cpoKey.toUpperCase(),
      legalNameShort: null,
      tenantId: toScraperTenantId(cpoKey),
      enabled: true,
      priority: 100,
      scraperKey: cpoKey,
      sourceType: normalizeSourceType(registry?.sourceType || "official"),
      targetUrlHint: registry?.pricingUrl || null,
      lastRunAt: null,
      lastRunStatus: null,
      lastRunMessage: null,
      createdAt: now,
      updatedAt: now,
    };

    if (!existing) {
      collections.cpoSourceConfigs.push(next);
    }

    if (input.cpoName !== undefined) next.cpoName = normalizeText(String(input.cpoName)) || next.cpoName;
    if (input.legalNameShort !== undefined) {
      next.legalNameShort = normalizeLegalNameShort(input.legalNameShort);
    }
    if (input.tenantId !== undefined) {
      // Enforced invariant: each CPO scraper is its own tenant.
      next.tenantId = toScraperTenantId(cpoKey);
    }
    if (input.enabled !== undefined) next.enabled = Boolean(input.enabled);
    if (input.priority !== undefined) next.priority = Math.max(0, Math.floor(Number(input.priority) || 0));
    if (input.scraperKey !== undefined) next.scraperKey = normalizeCpoKey(String(input.scraperKey)) || next.scraperKey;
    if (input.sourceType !== undefined) next.sourceType = normalizeSourceType(input.sourceType);
    if (input.targetUrlHint !== undefined) {
      const value = normalizeText(String(input.targetUrlHint || ""));
      next.targetUrlHint = value || null;
    }
    next.tenantId = toScraperTenantId(cpoKey);
    next.updatedAt = now;

    this.writeDatabase(db);
    return next;
  }

  toggleSourceConfig(cpoKeyRaw: string, enabled: boolean): CpoSourceConfigCollectionItem {
    return this.upsertSourceConfig(cpoKeyRaw, { enabled: Boolean(enabled) });
  }

  applyPipelineSourceOutcomes(outcomes: CpoTenantPipelineSourceSummary[]): void {
    if (!Array.isArray(outcomes) || outcomes.length === 0) return;
    const db = this.readDatabase();
    const collections = db.collections;
    const now = nowIso();
    let changed = false;

    for (const outcome of outcomes) {
      const cpoKey = normalizeCpoKey(outcome.cpoKey);
      if (!cpoKey) continue;
      const config = collections.cpoSourceConfigs.find((item) => item.cpoKey === cpoKey);
      if (!config) continue;
      config.lastRunAt = now;
      config.lastRunStatus = outcome.status;
      config.lastRunMessage = outcome.error ? normalizeText(outcome.error) : null;
      config.tenantId = toScraperTenantId(config.cpoKey);
      config.updatedAt = now;
      changed = true;
    }

    if (changed) {
      this.writeDatabase(db);
    }
  }

  ingestReview(
    review: CpoPricingReviewResult,
    invariantViolations: CpoInvariantViolation[],
  ): CpoPricingIngestResult {
    const db = this.readDatabase();
    const collections = db.collections;
    const now = nowIso();
    const cpoKey = normalizeCpoKey(review.cpoKey);

    const pricingFingerprint = createPricingFingerprint(review);
    const policyFingerprint = createPolicyFingerprint(review);
    const pricingId = pricingSnapshotId(cpoKey, pricingFingerprint);
    const policyId = policySnapshotId(cpoKey, policyFingerprint);

    let registry = collections.cpoRegistry.find((item) => item.cpoKey === cpoKey);
    if (!registry) {
      registry = {
        cpoKey,
        cpoName: review.cpoName,
        sourceType: review.sourceType,
        pricingUrl: review.pricingUrl,
        status: "active",
        firstSeenAt: now,
        lastSeenAt: now,
        latestPricingSnapshotId: null,
        latestPolicySnapshotId: null,
        latestReviewEventId: null,
        createdAt: now,
        updatedAt: now,
      };
      collections.cpoRegistry.push(registry);
    }

    const previousPricingSnapshotId = registry.latestPricingSnapshotId;
    const previousPolicySnapshotId = registry.latestPolicySnapshotId;

    registry.cpoName = review.cpoName;
    registry.sourceType = review.sourceType;
    registry.pricingUrl = review.pricingUrl;
    registry.lastSeenAt = now;
    registry.updatedAt = now;

    const pricingSnapshotExists = collections.pricingSnapshots.some((snapshot) => snapshot.id === pricingId);
    if (!pricingSnapshotExists) {
      collections.pricingSnapshots.push({
        id: pricingId,
        cpoKey,
        sourceType: review.sourceType,
        pricingUrl: review.pricingUrl,
        fingerprint: pricingFingerprint,
        lineCount: review.lines.length,
        fetchedAt: review.fetchedAt,
        sourceUpdatedAt: review.sourceUpdatedAt,
        createdAt: now,
      });
      for (let i = 0; i < review.lines.length; i += 1) {
        const line = review.lines[i];
        const product = upsertPricingProduct(collections, cpoKey, line, now);
        collections.pricingLines.push({
          ...line,
          id: `${pricingId}_line_${String(i + 1).padStart(3, "0")}`,
          cpoKey,
          pricingSnapshotId: pricingId,
          productId: product.id,
        });
      }
    }

    const flatClauses = flattenPolicyClauses(review.policy);
    const policySnapshotExists = collections.policySnapshots.some((snapshot) => snapshot.id === policyId);
    if (!policySnapshotExists) {
      collections.policySnapshots.push({
        id: policyId,
        cpoKey,
        sourceType: review.sourceType,
        pricingUrl: review.pricingUrl,
        fingerprint: policyFingerprint,
        clauseCount: flatClauses.length,
        fetchedAt: review.fetchedAt,
        createdAt: now,
      });
      collections.policyClauses.push(...createPolicyClauseRows(cpoKey, policyId, flatClauses));
    }

    const reviewEventId = createReviewEventId(cpoKey);
    collections.reviewEvents.push({
      id: reviewEventId,
      cpoKey,
      sourceType: review.sourceType,
      pricingUrl: review.pricingUrl,
      fetchedAt: review.fetchedAt,
      sourceUpdatedAt: review.sourceUpdatedAt,
      pricingSnapshotId: pricingId,
      policySnapshotId: policyId,
      notes: sanitizeTextArray(review.notes),
      warnings: sanitizeTextArray(review.warnings),
      invariantViolations,
      createdAt: now,
    });

    registry.latestPricingSnapshotId = pricingId;
    registry.latestPolicySnapshotId = policyId;
    registry.latestReviewEventId = reviewEventId;

    this.writeDatabase({
      ...db,
      collections,
    });

    return {
      cpoKey,
      reviewEventId,
      previousPricingSnapshotId,
      previousPolicySnapshotId,
      pricingSnapshotId: pricingId,
      policySnapshotId: policyId,
      pricingChanged: !pricingSnapshotExists,
      policyChanged: !policySnapshotExists,
      invariantViolations,
    };
  }

  createComparisonAndNotifications(ingest: CpoPricingIngestResult): {
    comparison: CpoPricingComparisonResult | null;
    notifications: CpoChangeNotificationCollectionItem[];
  } {
    const db = this.readDatabase();
    const collections = db.collections;
    const cpoKey = normalizeCpoKey(ingest.cpoKey);
    const now = nowIso();

    const toPricingSnapshot = collections.pricingSnapshots.find((item) => item.id === ingest.pricingSnapshotId);
    const toPolicySnapshot = collections.policySnapshots.find((item) => item.id === ingest.policySnapshotId);
    const reviewEvent = collections.reviewEvents.find((event) => event.id === ingest.reviewEventId);
    const cpo = collections.cpoRegistry.find((item) => item.cpoKey === cpoKey);
    if (!toPricingSnapshot || !toPolicySnapshot || !reviewEvent || !cpo) {
      return { comparison: null, notifications: [] };
    }

    const hasBaselinePricing = ingest.previousPricingSnapshotId !== null;
    const toLines = collections.pricingLines.filter((line) => line.pricingSnapshotId === ingest.pricingSnapshotId);
    const fromLines = hasBaselinePricing
      ? collections.pricingLines.filter((line) => line.pricingSnapshotId === ingest.previousPricingSnapshotId)
      : [];

    const lineChanges = hasBaselinePricing ? comparePricingLines(fromLines, toLines) : [];
    const summary = summarizeLineChanges(lineChanges);
    const hasPriceChange = hasBaselinePricing && summary.changedLinesCount > 0;
    const hasPolicyChange =
      ingest.previousPolicySnapshotId !== null && ingest.previousPolicySnapshotId !== ingest.policySnapshotId;

    const comparisonId = createComparisonId(cpoKey);
    const comparisonRow: CpoPriceComparisonCollectionItem = {
      id: comparisonId,
      cpoKey,
      reviewEventId: ingest.reviewEventId,
      fromPricingSnapshotId: ingest.previousPricingSnapshotId,
      toPricingSnapshotId: ingest.pricingSnapshotId,
      fromPolicySnapshotId: ingest.previousPolicySnapshotId,
      toPolicySnapshotId: ingest.policySnapshotId,
      hasPriceChange,
      hasPolicyChange,
      totalLinesCompared: summary.totalLinesCompared,
      changedLinesCount: summary.changedLinesCount,
      increasedLinesCount: summary.increasedLinesCount,
      decreasedLinesCount: summary.decreasedLinesCount,
      addedLinesCount: summary.addedLinesCount,
      removedLinesCount: summary.removedLinesCount,
      unchangedLinesCount: summary.unchangedLinesCount,
      netDeltaTlPerKwh: summary.netDeltaTlPerKwh,
      maxAbsoluteDeltaTlPerKwh: summary.maxAbsoluteDeltaTlPerKwh,
      maxAbsoluteDeltaPercent: summary.maxAbsoluteDeltaPercent,
      createdAt: now,
    };
    collections.priceComparisons.push(comparisonRow);
    collections.comparisonLines.push(...toLineCollectionRows(comparisonId, cpoKey, lineChanges));

    const notifications: CpoChangeNotificationCollectionItem[] = [];
    if (hasPriceChange) {
      const text = buildNotificationText(cpo.cpoName, comparisonRow);
      const notification: CpoChangeNotificationCollectionItem = {
        id: createNotificationId(cpoKey),
        cpoKey,
        reviewEventId: ingest.reviewEventId,
        comparisonId,
        level: text.level,
        title: text.title,
        message: text.message,
        acknowledgedAt: null,
        createdAt: now,
      };
      collections.notifications.push(notification);
      notifications.push(notification);
    }

    this.writeDatabase({
      ...db,
      collections,
    });

    return {
      comparison: {
        comparison: comparisonRow,
        lineChanges,
      },
      notifications,
    };
  }

  getLatestComparisonByCpo(cpoKey: string): CpoPricingComparisonResult | null {
    const key = normalizeCpoKey(cpoKey);
    const db = this.readDatabase();
    const comparison = [...db.collections.priceComparisons]
      .filter((item) => item.cpoKey === key)
      .sort((a, b) => {
        const left = new Date(a.createdAt).getTime();
        const right = new Date(b.createdAt).getTime();
        return right - left;
      })[0];
    if (!comparison) return null;
    const lineChanges = db.collections.comparisonLines
      .filter((line) => line.comparisonId === comparison.id)
      .map((line) => ({
        changeType: line.changeType,
        categoryName: line.categoryName,
        tariffCode: line.tariffCode,
        connectorLabel: line.connectorLabel,
        connectorType: line.connectorType,
        oldPriceTlPerKwh: line.oldPriceTlPerKwh,
        newPriceTlPerKwh: line.newPriceTlPerKwh,
        deltaAmountTlPerKwh: line.deltaAmountTlPerKwh,
        deltaPercent: line.deltaPercent,
        absoluteDeltaTlPerKwh: line.absoluteDeltaTlPerKwh,
        absoluteDeltaPercent: line.absoluteDeltaPercent,
      }));
    return {
      comparison,
      lineChanges,
    };
  }

  listNotifications(cpoKey?: string, includeAcknowledged = false): CpoChangeNotificationCollectionItem[] {
    const key = normalizeText(String(cpoKey || "")).toLowerCase();
    const db = this.readDatabase();
    return [...db.collections.notifications]
      .filter((item) => {
        if (key && item.cpoKey !== key) return false;
        if (!includeAcknowledged && item.acknowledgedAt) return false;
        return true;
      })
      .sort((a, b) => {
        const left = new Date(a.createdAt).getTime();
        const right = new Date(b.createdAt).getTime();
        return right - left;
      });
  }

  acknowledgeNotification(notificationId: string): CpoChangeNotificationCollectionItem | null {
    const targetId = normalizeText(notificationId);
    if (!targetId) return null;
    const db = this.readDatabase();
    const item = db.collections.notifications.find((notification) => notification.id === targetId);
    if (!item) return null;
    if (!item.acknowledgedAt) {
      item.acknowledgedAt = nowIso();
      this.writeDatabase(db);
    }
    return item;
  }

  getLatestByCpo(cpoKey: string): CpoLatestView | null {
    const key = normalizeCpoKey(cpoKey);
    const db = this.readDatabase();
    const registry = db.collections.cpoRegistry.find((item) => item.cpoKey === key);
    if (!registry) return null;

    const events = sortByFetchedAtDesc(db.collections.reviewEvents.filter((event) => event.cpoKey === key));
    const latestEvent =
      (registry.latestReviewEventId
        ? events.find((event) => event.id === registry.latestReviewEventId)
        : null) || events[0];
    if (!latestEvent) return null;

    const pricingSnapshot = db.collections.pricingSnapshots.find((snapshot) => snapshot.id === latestEvent.pricingSnapshotId);
    const policySnapshot = db.collections.policySnapshots.find((snapshot) => snapshot.id === latestEvent.policySnapshotId);
    if (!pricingSnapshot || !policySnapshot) return null;

    const pricingLines = db.collections.pricingLines.filter((line) => line.pricingSnapshotId === pricingSnapshot.id);
    const pricingProductIds = new Set(pricingLines.map((line) => line.productId).filter(Boolean));
    const pricingProducts = db.collections.pricingProducts
      .filter((product) => product.cpoKey === key && pricingProductIds.has(product.id))
      .sort((a, b) => a.productName.localeCompare(b.productName, "tr"));
    const policyClauses = db.collections.policyClauses.filter((clause) => clause.policySnapshotId === policySnapshot.id);

    return {
      cpo: registry,
      reviewEvent: latestEvent,
      pricingSnapshot,
      pricingProducts,
      pricingLines,
      policySnapshot,
      policyClauses,
    };
  }

  getHistoryByCpo(cpoKey: string, limit = 20): CpoHistoryEntry[] {
    const key = normalizeCpoKey(cpoKey);
    const db = this.readDatabase();
    const cappedLimit = Math.max(1, Math.min(Number(limit) || 20, 200));
    const events = sortByFetchedAtDesc(db.collections.reviewEvents.filter((event) => event.cpoKey === key)).slice(0, cappedLimit);
    return events
      .map((event) => {
        const pricingSnapshot = db.collections.pricingSnapshots.find((snapshot) => snapshot.id === event.pricingSnapshotId);
        const policySnapshot = db.collections.policySnapshots.find((snapshot) => snapshot.id === event.policySnapshotId);
        if (!pricingSnapshot || !policySnapshot) return null;
        return {
          reviewEvent: event,
          pricingSnapshot,
          pricingLines: db.collections.pricingLines.filter((line) => line.pricingSnapshotId === pricingSnapshot.id),
          policySnapshot,
          policyClauses: db.collections.policyClauses.filter((clause) => clause.policySnapshotId === policySnapshot.id),
        };
      })
      .filter((entry): entry is CpoHistoryEntry => entry !== null);
  }
}
