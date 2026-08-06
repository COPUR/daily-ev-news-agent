import { listCanonicalCpoReviewers, listSupportedCpoReviewers, reviewCpoPricing } from "../cpoPricing/index.js";
import type { CpoPricingReviewResult } from "../cpoPricing/types.js";
import { logger } from "../../utils/logger.js";
import { validateCpoPricingReviewInvariants } from "./invariants.js";
import { CpoPricingMongoRepository } from "./repository.js";
import { buildCpoSourceConfigSeeds } from "./sourceCatalog.js";
import type {
  CpoChangeNotificationCollectionItem,
  CpoBatchReviewItem,
  CpoBatchReviewResult,
  CpoHistoryEntry,
  CpoInvariantViolation,
  CpoLatestView,
  CpoLatestResultRow,
  CpoPipelinePlan,
  CpoPricingComparisonResult,
  CpoPricingIngestResult,
  CpoReviewExecutionResult,
  CpoReviewOptions,
  CpoSourceConfigCollectionItem,
  CpoSourceConfigListFilters,
  CpoSourceConfigSeedItem,
  CpoSourceConfigUpsertInput,
  CpoTenantPipelineSourceSummary,
} from "./types.js";

function normalizeCpoKey(raw: string): string {
  return String(raw || "")
    .trim()
    .toLowerCase();
}

function normalizeTenantId(raw: string): string {
  return String(raw || "").trim();
}

function normalizeText(raw: string): string {
  return String(raw || "")
    .replace(/\s+/g, " ")
    .trim();
}

function truncateText(value: string, max = 96): string {
  const text = normalizeText(value);
  if (!text) return "";
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 3)).trim()}...`;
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

function fallbackProductId(cpoKey: string, productName: string): string {
  return `${normalizeIdentifierPart(cpoKey)}_${normalizeIdentifierPart(productName)}`;
}

function formatTlPerKwh(value: number): string {
  return new Intl.NumberFormat("tr-TR", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value);
}

function isSimpleConnectorCode(value: string, connectorType: "ac" | "dc"): boolean {
  const text = normalizeText(value).toUpperCase();
  if (!text) return false;
  if (connectorType === "ac") {
    return /^AC[-\s]?\d{1,3}$/.test(text);
  }
  return /^(DC(?:\s*CCS)?|CCS|HPC)[-\s]?\d{1,3}$/.test(text);
}

function powerBandLabel(min: number | null, max: number | null): string | null {
  const hasMin = min !== null && min !== undefined && Number.isFinite(Number(min));
  const hasMax = max !== null && max !== undefined && Number.isFinite(Number(max));
  const minNum = hasMin ? Number(min) : null;
  const maxNum = hasMax ? Number(max) : null;
  if (minNum !== null && maxNum !== null) {
    if (minNum === maxNum) return `${minNum}kW`;
    return `${minNum}-${maxNum}kW`;
  }
  if (maxNum !== null) return `<=${maxNum}kW`;
  if (minNum !== null) return `>=${minNum}kW`;
  return null;
}

function summarizeConnectorPrices(
  latest: CpoLatestView | null,
  connectorType: "ac" | "dc",
): string {
  const lines = (latest?.pricingLines || [])
    .filter((line) => line.connectorType === connectorType)
    .map((line) => ({
      price: Number(line.unitPriceTlPerKwh),
      tariffCode: normalizeText(line.tariffCode),
      connectorLabel: normalizeText(line.connectorLabel),
      powerBand: powerBandLabel(line.powerKwMin, line.powerKwMax),
    }))
    .filter((line) => Number.isFinite(line.price) && line.price > 0);

  if (!lines.length) return "-";

  const unique = new Map<string, (typeof lines)[number]>();
  for (const line of lines) {
    const key = `${line.tariffCode}|${line.connectorLabel}|${line.price}|${line.powerBand || ""}`;
    if (!unique.has(key)) unique.set(key, line);
  }
  const deduped = [...unique.values()];
  const prices = [...new Set(deduped.map((line) => line.price))].sort((a, b) => a - b);

  if (prices.length === 1) {
    return formatTlPerKwh(prices[0]);
  }

  const hasOnlySimpleCodes = deduped.every((line) =>
    isSimpleConnectorCode(line.tariffCode || line.connectorLabel, connectorType)
    || isSimpleConnectorCode(line.connectorLabel || line.tariffCode, connectorType)
  );
  if (hasOnlySimpleCodes && deduped.length >= 2) {
    return `${formatTlPerKwh(prices[0])}-${formatTlPerKwh(prices[prices.length - 1])}`;
  }

  const labelled = deduped
    .map((line) => ({
      label: line.powerBand || line.connectorLabel || line.tariffCode || `${connectorType.toUpperCase()}-${formatTlPerKwh(line.price)}`,
      price: line.price,
    }))
    .sort((a, b) => a.price - b.price);

  if (labelled.length <= 3) {
    return labelled.map((line) => `${line.label}:${formatTlPerKwh(line.price)}`).join(" / ");
  }

  return `${formatTlPerKwh(prices[0])}-${formatTlPerKwh(prices[prices.length - 1])}`;
}

function summarizePolicyNotes(latest: CpoLatestView | null): string {
  if (!latest) return "-";
  const notes = latest.reviewEvent.notes || [];
  const warnings = latest.reviewEvent.warnings || [];
  const clauses = latest.policyClauses || [];
  const textPool = [
    ...notes,
    ...warnings,
    ...clauses.map((clause) => `${clause.title || ""} ${clause.text || ""}`),
  ]
    .map((item) => normalizeText(item).toLowerCase())
    .filter(Boolean);
  const has = (pattern: RegExp) => textPool.some((item) => pattern.test(item));

  const tags: string[] = [];
  if (has(/misafir|guest|depozito|deposit|guest_deposit|işlem başına|islem basina/)) {
    tags.push("Misafir depozito");
  }
  if (has(/idle|işgaliye|park|idle_fee|idle_grace|dakika başına|dakika basina/)) {
    tags.push("Idle ücreti");
  }
  if (has(/rezervasyon|reservation|no-show|no show/)) {
    tags.push("Rezervasyon");
  }
  if (has(/kdv/)) {
    tags.push("KDV bilgisi");
  }
  if (warnings.length) {
    tags.push("Uyarı var");
  }

  if (tags.length > 0) {
    return tags.join(" + ");
  }

  const firstClause = clauses.find((clause) => normalizeText(clause.text));
  if (firstClause) {
    return truncateText(firstClause.text);
  }
  if (notes.length > 0) {
    return truncateText(notes[0]);
  }
  return "-";
}

function normalizeCpoKeys(cpoKeys: string[] | null | undefined): string[] {
  const keys = Array.isArray(cpoKeys) ? cpoKeys : [];
  const normalized = keys
    .map((item) => normalizeCpoKey(item))
    .filter(Boolean);
  return [...new Set(normalized)].sort((a, b) => a.localeCompare(b));
}

function invariantErrorMessage(cpoKey: string, count: number): string {
  return `Invariant check failed for ${cpoKey}: ${count} error(s).`;
}

function executionStatus(errorCount: number): "success" | "partial" {
  return errorCount > 0 ? "partial" : "success";
}

type CpoSourceSeedProvider = () => CpoSourceConfigSeedItem[];

function defaultSourceSeedProvider(): CpoSourceConfigSeedItem[] {
  return buildCpoSourceConfigSeeds({
    supportedReviewerKeys: listCanonicalCpoReviewers(),
  });
}

export class CpoPricingEngineService {
  private lastSourceSyncSignature: string | null = null;

  constructor(
    private readonly repository = new CpoPricingMongoRepository(),
    private readonly sourceSeedProvider: CpoSourceSeedProvider = defaultSourceSeedProvider,
  ) {}

  supportedCpos(): string[] {
    return listSupportedCpoReviewers();
  }

  private async syncSourceConfigs() {
    const seeds = this.sourceSeedProvider();
    const synced = await this.repository.syncSourceConfigs(seeds);
    const enabled = synced.filter((item) => item.enabled).length;
    const signature = `${synced.length}:${enabled}`;
    if (signature !== this.lastSourceSyncSignature) {
      logger.info(
        {
          sourceConfigCount: synced.length,
          enabledSourceConfigCount: enabled,
        },
        "cpo_source_configs_synced",
      );
      this.lastSourceSyncSignature = signature;
    }
  }

  getSchemaDescriptor() {
    return this.repository.getSchemaDescriptor();
  }

  getStoreStats() {
    return this.repository.getStats();
  }

  async listSourceConfigs(filters: CpoSourceConfigListFilters = {}): Promise<CpoSourceConfigCollectionItem[]> {
    await this.syncSourceConfigs();
    return this.repository.listSourceConfigs(filters);
  }

  async upsertSourceConfig(cpoKey: string, input: CpoSourceConfigUpsertInput): Promise<CpoSourceConfigCollectionItem> {
    await this.syncSourceConfigs();
    return this.repository.upsertSourceConfig(cpoKey, input);
  }

  async toggleSourceConfig(cpoKey: string, enabled: boolean): Promise<CpoSourceConfigCollectionItem> {
    await this.syncSourceConfigs();
    return this.repository.toggleSourceConfig(cpoKey, enabled);
  }

  async buildPipelinePlan(filters: {
    tenantIds?: string[];
    cpoKeys?: string[];
    includeDisabled?: boolean;
  } = {}): Promise<CpoPipelinePlan> {
    const tenantSet = new Set((filters.tenantIds || []).map((item) => normalizeTenantId(item)).filter(Boolean));
    const cpoSet = new Set((filters.cpoKeys || []).map((item) => normalizeCpoKey(item)).filter(Boolean));
    const sourceConfigs = (await this.listSourceConfigs({
      includeDisabled: filters.includeDisabled !== true ? false : true,
    })).filter((item) => {
      if (tenantSet.size > 0 && !tenantSet.has(item.tenantId)) return false;
      if (cpoSet.size > 0 && !cpoSet.has(item.cpoKey)) return false;
      return true;
    });

    const tenants = sourceConfigs
      .map((config) => ({
        tenantId: normalizeTenantId(config.tenantId) || normalizeCpoKey(config.cpoKey),
        cpoKeys: [config.cpoKey],
      }))
      .sort((a, b) => a.tenantId.localeCompare(b.tenantId));

    return {
      generatedAt: new Date().toISOString(),
      totalEnabledSources: sourceConfigs.length,
      tenants,
      sourceConfigs,
    };
  }

  async applyPipelineSourceOutcomes(outcomes: CpoTenantPipelineSourceSummary[]): Promise<void> {
    await this.repository.applyPipelineSourceOutcomes(outcomes);
  }

  async buildLatestResults(filters: {
    tenantId?: string;
    cpoKeys?: string[];
    includeDisabled?: boolean;
  } = {}): Promise<CpoLatestResultRow[]> {
    const sourceConfigs = await this.listSourceConfigs({
      tenantId: filters.tenantId,
      cpoKeys: filters.cpoKeys,
      includeDisabled: filters.includeDisabled !== false,
    });

    const rows: CpoLatestResultRow[] = [];

    for (const config of sourceConfigs) {
      const [latest, comparison, openNotifications] = await Promise.all([
        this.repository.getLatestByCpo(config.cpoKey),
        this.repository.getLatestComparisonByCpo(config.cpoKey),
        this.repository.listNotifications(config.cpoKey, false),
      ]);
      const notesSummary = summarizePolicyNotes(latest);
      const productMap = new Map(
        (latest?.pricingProducts || []).map((item) => [String(item.id || ""), item]),
      );
      const pricingLines = (latest?.pricingLines || [])
        .slice()
        .sort((a, b) => {
          const connectorDiff = String(a.connectorType || "").localeCompare(String(b.connectorType || ""));
          if (connectorDiff !== 0) return connectorDiff;
          const categoryDiff = String(a.categoryName || "").localeCompare(String(b.categoryName || ""), "tr");
          if (categoryDiff !== 0) return categoryDiff;
          return Number(a.unitPriceTlPerKwh || 0) - Number(b.unitPriceTlPerKwh || 0);
        });

      if (!pricingLines.length) {
        rows.push({
          cpoKey: config.cpoKey,
          cpoName: config.cpoName,
          legalNameShort: config.legalNameShort || null,
          tenantId: config.tenantId,
          enabled: config.enabled,
          priority: config.priority,
          sourceType: config.sourceType,
          pricingUrl: latest?.pricingSnapshot?.pricingUrl || config.targetUrlHint || null,
          productId: fallbackProductId(config.cpoKey, "to_be_found"),
          productName: "To be found",
          productCategory: "-",
          productDescription: null,
          connectorType: "other",
          connectorLabel: "-",
          tariffCode: "-",
          categoryName: "-",
          unit: null,
          priceTlPerKwh: null,
          notesSummary,
          lastRunAt: config.lastRunAt,
          lastRunStatus: config.lastRunStatus,
          latestFetchedAt: latest?.reviewEvent?.fetchedAt || null,
          latestComparisonAt: comparison?.comparison?.createdAt || null,
          changedLinesCount: comparison?.comparison?.changedLinesCount || 0,
          maxAbsoluteDeltaPercent: comparison?.comparison?.maxAbsoluteDeltaPercent ?? null,
          netDeltaTlPerKwh: comparison?.comparison?.netDeltaTlPerKwh || 0,
          notificationOpenCount: openNotifications.length,
        });
        continue;
      }

      for (const line of pricingLines) {
        const product = productMap.get(String(line.productId || ""));
        const fallbackName =
          normalizeText(line.connectorLabel)
          || normalizeText(line.tariffCode)
          || normalizeText(line.categoryName)
          || String(line.connectorType || "other").toUpperCase();
        const productName = normalizeText(product?.productName || fallbackName) || fallbackName;
        const productCategory =
          normalizeText(product?.productCategory || line.tariffCode || line.categoryName || "")
          || String(line.connectorType || "other").toUpperCase();

        const descriptionParts: string[] = [];
        const powerBand = powerBandLabel(line.powerKwMin, line.powerKwMax);
        if (powerBand) descriptionParts.push(`Güç: ${powerBand}`);
        const fallbackDescription = descriptionParts.length ? descriptionParts.join(" | ") : null;

        const price = Number(line.unitPriceTlPerKwh);
        rows.push({
          cpoKey: config.cpoKey,
          cpoName: config.cpoName,
          legalNameShort: config.legalNameShort || null,
          tenantId: config.tenantId,
          enabled: config.enabled,
          priority: config.priority,
          sourceType: config.sourceType,
          pricingUrl: latest?.pricingSnapshot?.pricingUrl || config.targetUrlHint || null,
          productId: product?.id || fallbackProductId(config.cpoKey, productName),
          productName,
          productCategory,
          productDescription: product?.productDescription || fallbackDescription,
          connectorType: line.connectorType,
          connectorLabel: normalizeText(line.connectorLabel) || "-",
          tariffCode: normalizeText(line.tariffCode) || "-",
          categoryName: normalizeText(line.categoryName) || "-",
          unit: normalizeText(line.unit) || "TL/kWh",
          priceTlPerKwh: Number.isFinite(price) ? Number(price.toFixed(6)) : null,
          notesSummary,
          lastRunAt: config.lastRunAt,
          lastRunStatus: config.lastRunStatus,
          latestFetchedAt: latest?.reviewEvent?.fetchedAt || null,
          latestComparisonAt: comparison?.comparison?.createdAt || null,
          changedLinesCount: comparison?.comparison?.changedLinesCount || 0,
          maxAbsoluteDeltaPercent: comparison?.comparison?.maxAbsoluteDeltaPercent ?? null,
          netDeltaTlPerKwh: comparison?.comparison?.netDeltaTlPerKwh || 0,
          notificationOpenCount: openNotifications.length,
        });
      }
    }

    return rows.sort((a, b) => {
      const cpoDiff = String(a.cpoName || "").localeCompare(String(b.cpoName || ""), "tr");
      if (cpoDiff !== 0) return cpoDiff;
      const connectorDiff = String(a.connectorType || "").localeCompare(String(b.connectorType || ""));
      if (connectorDiff !== 0) return connectorDiff;
      const priceA = a.priceTlPerKwh ?? Number.POSITIVE_INFINITY;
      const priceB = b.priceTlPerKwh ?? Number.POSITIVE_INFINITY;
      if (priceA !== priceB) return priceA - priceB;
      return String(a.productName || "").localeCompare(String(b.productName || ""), "tr");
    });
  }

  listCpos() {
    return this.repository.listCpos();
  }

  async getLatestByCpo(cpoKey: string): Promise<CpoLatestView | null> {
    return this.repository.getLatestByCpo(cpoKey);
  }

  async getHistoryByCpo(cpoKey: string, limit = 20): Promise<CpoHistoryEntry[]> {
    return this.repository.getHistoryByCpo(cpoKey, limit);
  }

  async getLatestComparisonByCpo(cpoKey: string): Promise<CpoPricingComparisonResult | null> {
    return this.repository.getLatestComparisonByCpo(cpoKey);
  }

  async listNotifications(cpoKey?: string, includeAcknowledged = false): Promise<CpoChangeNotificationCollectionItem[]> {
    return this.repository.listNotifications(cpoKey, includeAcknowledged);
  }

  async acknowledgeNotification(notificationId: string): Promise<CpoChangeNotificationCollectionItem | null> {
    return this.repository.acknowledgeNotification(notificationId);
  }

  async persistReviewedPayload(
    review: CpoPricingReviewResult,
    invariantViolations: CpoInvariantViolation[],
  ): Promise<{
    ingestResult: CpoPricingIngestResult;
    comparison: CpoPricingComparisonResult | null;
    notifications: CpoChangeNotificationCollectionItem[];
  }> {
    const ingestResult = await this.repository.ingestReview(review, invariantViolations);
    const comparisonEnvelope = await this.repository.createComparisonAndNotifications(ingestResult);
    return {
      ingestResult,
      comparison: comparisonEnvelope.comparison,
      notifications: comparisonEnvelope.notifications,
    };
  }

  async reviewSingle(cpoKey: string, options: CpoReviewOptions = {}): Promise<CpoReviewExecutionResult> {
    const key = normalizeCpoKey(cpoKey);
    if (!key) {
      throw new Error("cpoKey is required.");
    }

    const review = await reviewCpoPricing(key);
    const invariantViolations = validateCpoPricingReviewInvariants(review);
    const errorCount = invariantViolations.filter((item) => item.severity === "error").length;

    if (options.strictInvariants && errorCount > 0) {
      throw new Error(invariantErrorMessage(key, errorCount));
    }

    const persist = options.persist !== false;
    const persisted = persist
      ? await this.persistReviewedPayload(review, invariantViolations)
      : { ingestResult: null, comparison: null, notifications: [] };

    return {
      cpoKey: key,
      status: executionStatus(errorCount),
      review,
      invariantViolations,
      ingestResult: persisted.ingestResult,
      comparison: persisted.comparison,
      notifications: persisted.notifications,
    };
  }

  async reviewBatch(cpoKeys: string[] | null | undefined, options: CpoReviewOptions = {}): Promise<CpoBatchReviewResult> {
    const startedAt = new Date().toISOString();
    const keys = normalizeCpoKeys(cpoKeys);
    const targetKeys = keys.length ? keys : this.supportedCpos();
    const items: CpoBatchReviewItem[] = [];

    for (const cpoKey of targetKeys) {
      try {
        const execution = await this.reviewSingle(cpoKey, options);
        items.push({
          cpoKey,
          status: execution.status,
          review: execution.review,
          invariantViolations: execution.invariantViolations,
          ingestResult: execution.ingestResult,
          comparison: execution.comparison,
          notifications: execution.notifications,
          error: null,
        });
      } catch (error) {
        items.push({
          cpoKey,
          status: "failed",
          review: null,
          invariantViolations: [],
          ingestResult: null,
          comparison: null,
          notifications: [],
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    const success = items.filter((item) => item.status === "success").length;
    const partial = items.filter((item) => item.status === "partial").length;
    const failed = items.filter((item) => item.status === "failed").length;

    return {
      startedAt,
      finishedAt: new Date().toISOString(),
      cpoKeys: targetKeys,
      total: targetKeys.length,
      success,
      partial,
      failed,
      items,
    };
  }
}

export const cpoPricingEngineService = new CpoPricingEngineService();
