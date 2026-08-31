import crypto from "node:crypto";
import { withMongoTransaction } from "../../infrastructure/mongodb/connection.js";
import {
  CpoComparisonLineModel,
  CpoNotificationModel,
  CpoPolicyClauseModel,
  CpoPolicySnapshotModel,
  CpoPriceComparisonModel,
  CpoPricingLineModel,
  CpoPricingProductModel,
  CpoPricingSnapshotModel,
  CpoRegistryModel,
  CpoReviewEventModel,
  CpoSourceConfigModel,
} from "../../infrastructure/mongodb/models.js";
import type { CpoPolicyClause, CpoPolicyClauseKey, CpoPricingReviewResult } from "../cpoPricing/types.js";
import { comparePricingLines } from "./comparison.js";
import { flattenPolicyClauses } from "./invariants.js";
import type {
  CpoChangeNotificationCollectionItem,
  CpoHistoryEntry,
  CpoInvariantViolation,
  CpoLatestView,
  CpoPriceChangeLine,
  CpoPriceComparisonCollectionItem,
  CpoPriceComparisonLineCollectionItem,
  CpoPricingComparisonResult,
  CpoPricingEngineStats,
  CpoPricingIngestResult,
  CpoPricingProductCollectionItem,
  CpoRegistrySummary,
  CpoSchemaDescriptor,
  CpoSourceConfigCollectionItem,
  CpoSourceConfigListFilters,
  CpoSourceConfigSeedItem,
  CpoSourceConfigUpsertInput,
  CpoTenantPipelineSourceSummary,
} from "./types.js";

function nowIso() { return new Date().toISOString(); }
function normalizeText(raw: unknown) { return String(raw ?? "").replace(/\s+/g, " ").trim(); }
function normalizeCpoKey(raw: unknown) { return normalizeText(raw).toLowerCase(); }
function normalizeSourceType(raw: unknown): "official" | "aggregator" { return normalizeText(raw).toLowerCase() === "aggregator" ? "aggregator" : "official"; }
function normalizeConnectorType(raw: unknown): "ac" | "dc" | "other" { const value = normalizeText(raw).toLowerCase(); return value === "ac" || value === "dc" ? value : "other"; }
function normalizePriority(raw: unknown, fallback: number) { const value = Number(raw); return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : fallback; }
function toTenantId(cpoKey: string) { return normalizeCpoKey(cpoKey) || "unknown"; }
function sourceConfigId(cpoKey: string) { return `source_${normalizeCpoKey(cpoKey)}`; }
function shortHash(value: string) { return value.slice(0, 12); }
function clean<T>(row: T): T {
  if (!row || typeof row !== "object") return row;
  const copy = { ...(row as Record<string, unknown>) };
  delete copy._id;
  delete copy.__v;
  return copy as T;
}
function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stable(item)]));
  return value;
}
function fingerprint(value: unknown) { return crypto.createHash("sha256").update(JSON.stringify(stable(value))).digest("hex"); }
function identifier(raw: unknown) {
  return normalizeText(raw).toLocaleLowerCase("tr").replace(/ç/g, "c").replace(/ğ/g, "g").replace(/ı/g, "i").replace(/ö/g, "o").replace(/ş/g, "s").replace(/ü/g, "u").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "product";
}
function productForLine(cpoKey: string, line: CpoPricingReviewResult["lines"][number], at: string): CpoPricingProductCollectionItem {
  const productName = normalizeText(line.connectorLabel) || normalizeText(line.tariffCode) || normalizeText(line.categoryName) || line.connectorType.toUpperCase();
  const productCategory = [line.tariffCode, line.categoryName].map(normalizeText).find((value) => value && value.toLowerCase() !== productName.toLowerCase()) || line.connectorType.toUpperCase();
  const power = line.powerKwMin != null || line.powerKwMax != null ? `Güç: ${line.powerKwMin ?? ""}-${line.powerKwMax ?? ""} kW` : null;
  return {
    id: `${identifier(cpoKey)}_${identifier(productName)}`,
    cpoKey,
    productName,
    productCategory,
    productDescription: power,
    connectorType: normalizeConnectorType(line.connectorType),
    createdAt: at,
    updatedAt: at,
  };
}
function pricingFingerprint(review: CpoPricingReviewResult) {
  return fingerprint(review.lines.map((line) => ({ ...line, categoryName: normalizeText(line.categoryName), tariffCode: normalizeText(line.tariffCode).toUpperCase(), connectorLabel: normalizeText(line.connectorLabel) })).sort((a, b) => `${a.categoryName}|${a.tariffCode}`.localeCompare(`${b.categoryName}|${b.tariffCode}`)));
}
function policyFingerprint(review: CpoPricingReviewResult) {
  return fingerprint(flattenPolicyClauses(review.policy).map(({ clauseKey, clause }) => ({ clauseKey, key: clause.key, title: normalizeText(clause.title), text: normalizeText(clause.text), attributes: stable(clause.attributes || {}) })).sort((a, b) => `${a.clauseKey}|${a.title}|${a.text}`.localeCompare(`${b.clauseKey}|${b.title}|${b.text}`)));
}
function policyRows(cpoKey: string, snapshotId: string, clauses: Array<{ clauseKey: CpoPolicyClauseKey; clause: CpoPolicyClause }>) {
  return clauses.map(({ clauseKey, clause }, index) => ({ id: `${snapshotId}_clause_${String(index + 1).padStart(2, "0")}`, cpoKey, policySnapshotId: snapshotId, clauseKey, key: clause.key, title: clause.title, text: clause.text, attributes: clause.attributes || {} }));
}
function summarize(lines: CpoPriceChangeLine[]) {
  const count = (type: CpoPriceChangeLine["changeType"]) => lines.filter((line) => line.changeType === type).length;
  const increasedLinesCount = count("increase");
  const decreasedLinesCount = count("decrease");
  const addedLinesCount = count("added");
  const removedLinesCount = count("removed");
  const unchangedLinesCount = count("unchanged");
  return {
    totalLinesCompared: lines.length,
    changedLinesCount: increasedLinesCount + decreasedLinesCount + addedLinesCount + removedLinesCount,
    increasedLinesCount, decreasedLinesCount, addedLinesCount, removedLinesCount, unchangedLinesCount,
    netDeltaTlPerKwh: Number(lines.reduce((sum, line) => sum + Number(line.deltaAmountTlPerKwh || 0), 0).toFixed(6)),
    maxAbsoluteDeltaTlPerKwh: lines.reduce((max, line) => Math.max(max, line.absoluteDeltaTlPerKwh), 0),
    maxAbsoluteDeltaPercent: lines.reduce<number | null>((max, line) => line.absoluteDeltaPercent == null ? max : Math.max(max ?? 0, line.absoluteDeltaPercent), null),
  };
}
function comparisonLineRows(comparisonId: string, cpoKey: string, lines: CpoPriceChangeLine[]): CpoPriceComparisonLineCollectionItem[] {
  return lines.map((line, index) => ({ id: `${comparisonId}_line_${String(index + 1).padStart(3, "0")}`, comparisonId, cpoKey, ...line }));
}

export class CpoPricingMongoRepository {
  getStorageAuthority() { return "mongodb:cpo_*"; }

  getSchemaDescriptor(): CpoSchemaDescriptor {
    const ref = (name: string, purpose: string, foreignKeys: string[] = []) => ({ name, purpose, primaryKey: name === "cpoRegistry" ? "cpoKey" : "id", foreignKeys });
    return {
      schemaVersion: 3,
      schemaName: "cpo_pricing_engine/mongodb-v3",
      normalizationModel: "reference-first MongoDB",
      collections: [
        ref("cpoSourceConfigs", "Independently managed scraper source configuration.", ["cpoKey -> cpoRegistry.cpoKey"]),
        ref("cpoRegistry", "CPO authority and latest-version references."),
        ref("pricingSnapshots", "Immutable pricing versions.", ["cpoKey -> cpoRegistry.cpoKey"]),
        ref("pricingProducts", "Canonical CPO product identities.", ["cpoKey -> cpoRegistry.cpoKey"]),
        ref("pricingLines", "Tariff facts referenced by snapshot and product.", ["pricingSnapshotId -> pricingSnapshots.id", "productId -> pricingProducts.id"]),
        ref("policySnapshots", "Immutable policy versions.", ["cpoKey -> cpoRegistry.cpoKey"]),
        ref("policyClauses", "Policy facts referenced by snapshot.", ["policySnapshotId -> policySnapshots.id"]),
        ref("reviewEvents", "Review execution references.", ["pricingSnapshotId -> pricingSnapshots.id", "policySnapshotId -> policySnapshots.id"]),
        ref("priceComparisons", "Snapshot comparison summaries.", ["reviewEventId -> reviewEvents.id"]),
        ref("comparisonLines", "Line deltas referenced by comparison.", ["comparisonId -> priceComparisons.id"]),
        ref("notifications", "Acknowledgement lifecycle referencing a comparison.", ["comparisonId -> priceComparisons.id"]),
      ],
    };
  }

  async getStats(): Promise<CpoPricingEngineStats> {
    const models = [CpoSourceConfigModel, CpoRegistryModel, CpoPricingSnapshotModel, CpoPricingProductModel, CpoPricingLineModel, CpoPolicySnapshotModel, CpoPolicyClauseModel, CpoReviewEventModel, CpoPriceComparisonModel, CpoComparisonLineModel, CpoNotificationModel];
    const counts = await Promise.all(models.map((model) => model.estimatedDocumentCount()));
    const latest = await Promise.all(models.map((model) => model.findOne({}, { updatedAt: 1, createdAt: 1 }).sort({ updatedAt: -1, createdAt: -1 }).lean()));
    const updatedAt = latest.map((row: any) => row?.updatedAt || row?.createdAt || "").sort().at(-1) || nowIso();
    return { storagePath: "mongodb:cpo_*", sourceConfigCount: counts[0], cpoCount: counts[1], pricingSnapshotCount: counts[2], pricingProductCount: counts[3], pricingLineCount: counts[4], policySnapshotCount: counts[5], policyClauseCount: counts[6], reviewEventCount: counts[7], comparisonCount: counts[8], comparisonLineCount: counts[9], notificationCount: counts[10], updatedAt };
  }

  async listCpos(): Promise<CpoRegistrySummary[]> {
    const rows = await CpoRegistryModel.aggregate([
      { $sort: { cpoName: 1 } },
      { $lookup: { from: "cpo_pricing_snapshots", localField: "cpoKey", foreignField: "cpoKey", as: "pricing" } },
      { $lookup: { from: "cpo_policy_snapshots", localField: "cpoKey", foreignField: "cpoKey", as: "policy" } },
      { $lookup: { from: "cpo_review_events", localField: "cpoKey", foreignField: "cpoKey", as: "reviews" } },
      { $project: { _id: 0, cpo: "$$ROOT", pricingSnapshotCount: { $size: "$pricing" }, policySnapshotCount: { $size: "$policy" }, reviewEventCount: { $size: "$reviews" } } },
      { $unset: ["cpo.pricing", "cpo.policy", "cpo.reviews"] },
    ]);
    return rows as CpoRegistrySummary[];
  }

  async syncSourceConfigs(seedItemsRaw: CpoSourceConfigSeedItem[]): Promise<CpoSourceConfigCollectionItem[]> {
    const now = nowIso();
    const requestedLicenseNumbers = [...new Set(seedItemsRaw.map((item) => normalizeText(item.licenseNumber)).filter(Boolean))];
    const existingLicenseRows = requestedLicenseNumbers.length
      ? await CpoSourceConfigModel.find({ licenseNumber: { $in: requestedLicenseNumbers } }, { cpoKey: 1, licenseNumber: 1 }).lean()
      : [];
    const existingKeyByLicense = new Map(
      existingLicenseRows.map((row) => [normalizeText(row.licenseNumber), normalizeCpoKey(row.cpoKey)]),
    );
    const seeds = seedItemsRaw.map((item, index) => ({
      cpoKey: existingKeyByLicense.get(normalizeText(item.licenseNumber)) || normalizeCpoKey(item.cpoKey), cpoName: normalizeText(item.cpoName) || normalizeCpoKey(item.cpoKey).toUpperCase(),
      legalNameShort: normalizeText(item.legalNameShort) || null, tenantId: toTenantId(item.cpoKey), enabled: Boolean(item.enabled),
      priority: normalizePriority(item.priority, (index + 1) * 10), scraperKey: normalizeCpoKey(item.scraperKey || item.cpoKey),
      sourceType: normalizeSourceType(item.sourceType), targetUrlHint: normalizeText(item.targetUrlHint) || null,
      licenseNumber: normalizeText(item.licenseNumber) || null,
      licenseStatus: item.licenseStatus === "active" ? "active" as const : null,
      registeredBrands: [...new Set((item.registeredBrands || []).map(normalizeText).filter(Boolean))],
      catalogAuthority: item.catalogAuthority === "epdk" ? "epdk" as const : null,
    })).filter((item) => item.cpoKey);
    if (seeds.length) {
      await CpoSourceConfigModel.bulkWrite(seeds.map((seed) => ({ updateOne: {
        filter: { cpoKey: seed.cpoKey },
        update: { $set: { cpoName: seed.cpoName, legalNameShort: seed.legalNameShort, tenantId: seed.cpoKey, priority: seed.priority, scraperKey: seed.scraperKey, sourceType: seed.sourceType, targetUrlHint: seed.targetUrlHint, licenseNumber: seed.licenseNumber, licenseStatus: seed.licenseStatus, registeredBrands: seed.registeredBrands, catalogAuthority: seed.catalogAuthority, updatedAt: now }, $setOnInsert: { id: sourceConfigId(seed.cpoKey), enabled: seed.enabled, lastRunAt: null, lastRunStatus: null, lastRunMessage: null, createdAt: now } },
        upsert: true,
      } })), { ordered: false });
    }
    const activeEpdkLicenseNumbers = seeds
      .filter((seed) => seed.catalogAuthority === "epdk" && seed.licenseNumber)
      .map((seed) => seed.licenseNumber);
    if (activeEpdkLicenseNumbers.length) {
      await CpoSourceConfigModel.updateMany(
        { catalogAuthority: "epdk", licenseNumber: { $nin: activeEpdkLicenseNumbers } },
        { $set: { enabled: false, licenseStatus: null, lastRunStatus: "partial", lastRunMessage: "license_not_active_in_current_epdk_catalog", updatedAt: now } },
      );
    }
    return this.listSourceConfigs({ cpoKeys: seeds.map((seed) => seed.cpoKey), includeDisabled: true });
  }

  async ensureSourceConfigs(supportedCpoKeys: string[]) {
    return this.syncSourceConfigs([...new Set(supportedCpoKeys.map(normalizeCpoKey).filter(Boolean))].map((cpoKey, index) => ({ cpoKey, cpoName: cpoKey.toUpperCase(), legalNameShort: null, tenantId: cpoKey, enabled: true, priority: (index + 1) * 10, scraperKey: cpoKey, sourceType: "official", targetUrlHint: null, licenseNumber: null, licenseStatus: null, registeredBrands: [], catalogAuthority: null })));
  }

  async listSourceConfigs(filters: CpoSourceConfigListFilters = {}): Promise<CpoSourceConfigCollectionItem[]> {
    if (filters.supportedCpoKeys?.length) await this.ensureSourceConfigs(filters.supportedCpoKeys);
    const query: Record<string, unknown> = {};
    if (normalizeText(filters.tenantId)) query.tenantId = normalizeText(filters.tenantId);
    if (filters.includeDisabled === false) query.enabled = true;
    const keys = [...new Set([...(filters.cpoKeys || []), ...(filters.supportedCpoKeys || [])].map(normalizeCpoKey).filter(Boolean))];
    if (keys.length) query.cpoKey = { $in: keys };
    const rows = await CpoSourceConfigModel.find(query).sort({ tenantId: 1, priority: 1, cpoName: 1 }).lean();
    return rows.map((row) => clean(row)) as unknown as CpoSourceConfigCollectionItem[];
  }

  async upsertSourceConfig(cpoKeyRaw: string, input: CpoSourceConfigUpsertInput): Promise<CpoSourceConfigCollectionItem> {
    const cpoKey = normalizeCpoKey(cpoKeyRaw);
    if (!cpoKey) throw new Error("cpoKey is required.");
    const registry = await CpoRegistryModel.findOne({ cpoKey }).lean();
    const now = nowIso();
    const set: Record<string, unknown> = { tenantId: toTenantId(cpoKey), updatedAt: now };
    if (input.cpoName !== undefined) set.cpoName = normalizeText(input.cpoName) || cpoKey.toUpperCase();
    if (input.legalNameShort !== undefined) set.legalNameShort = normalizeText(input.legalNameShort) || null;
    if (input.enabled !== undefined) set.enabled = Boolean(input.enabled);
    if (input.priority !== undefined) set.priority = normalizePriority(input.priority, 100);
    if (input.scraperKey !== undefined) set.scraperKey = normalizeCpoKey(input.scraperKey) || cpoKey;
    if (input.sourceType !== undefined) set.sourceType = normalizeSourceType(input.sourceType);
    if (input.targetUrlHint !== undefined) set.targetUrlHint = normalizeText(input.targetUrlHint) || null;
    const row = await CpoSourceConfigModel.findOneAndUpdate(
      { cpoKey },
      { $set: set, $setOnInsert: { id: sourceConfigId(cpoKey), cpoKey, cpoName: registry?.cpoName || cpoKey.toUpperCase(), legalNameShort: null, enabled: true, priority: 100, scraperKey: cpoKey, sourceType: normalizeSourceType(registry?.sourceType), targetUrlHint: registry?.pricingUrl || null, licenseNumber: null, licenseStatus: null, registeredBrands: [], catalogAuthority: null, lastRunAt: null, lastRunStatus: null, lastRunMessage: null, createdAt: now } },
      { upsert: true, returnDocument: "after", setDefaultsOnInsert: true },
    ).lean();
    return clean(row!) as unknown as CpoSourceConfigCollectionItem;
  }

  async toggleSourceConfig(cpoKey: string, enabled: boolean) { return this.upsertSourceConfig(cpoKey, { enabled }); }

  async applyPipelineSourceOutcomes(outcomes: CpoTenantPipelineSourceSummary[]): Promise<void> {
    const now = nowIso();
    if (!outcomes.length) return;
    await CpoSourceConfigModel.bulkWrite(outcomes.map((item) => ({ updateOne: { filter: { cpoKey: normalizeCpoKey(item.cpoKey) }, update: { $set: { lastRunAt: now, lastRunStatus: item.status, lastRunMessage: normalizeText(item.error) || null, tenantId: toTenantId(item.cpoKey), updatedAt: now } } } })), { ordered: false });
  }

  async ingestReview(review: CpoPricingReviewResult, invariantViolations: CpoInvariantViolation[]): Promise<CpoPricingIngestResult> {
    const cpoKey = normalizeCpoKey(review.cpoKey);
    const at = nowIso();
    const pricingHash = pricingFingerprint(review);
    const policyHash = policyFingerprint(review);
    const pricingSnapshotId = `pricing_${cpoKey}_${shortHash(pricingHash)}`;
    const policySnapshotId = `policy_${cpoKey}_${shortHash(policyHash)}`;
    const reviewEventId = `review_${cpoKey}_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`;
    return withMongoTransaction(async (session) => {
      const previous = await CpoRegistryModel.findOne({ cpoKey }).session(session).lean();
      const pricingUpsert = await CpoPricingSnapshotModel.updateOne(
        { id: pricingSnapshotId },
        { $setOnInsert: { id: pricingSnapshotId, cpoKey, sourceType: review.sourceType, pricingUrl: review.pricingUrl, fingerprint: pricingHash, lineCount: review.lines.length, fetchedAt: review.fetchedAt, sourceUpdatedAt: review.sourceUpdatedAt, createdAt: at } },
        { upsert: true, session },
      );
      if (pricingUpsert.upsertedCount) {
        const products = review.lines.map((line) => productForLine(cpoKey, line, at));
        await CpoPricingProductModel.bulkWrite(products.map((product) => ({ updateOne: { filter: { id: product.id }, update: { $set: { ...product, createdAt: undefined, updatedAt: at }, $setOnInsert: { id: product.id, cpoKey, createdAt: at } }, upsert: true } })), { ordered: false, session });
        await CpoPricingLineModel.insertMany(review.lines.map((line, index) => ({ ...line, id: `${pricingSnapshotId}_line_${String(index + 1).padStart(3, "0")}`, cpoKey, pricingSnapshotId, productId: products[index].id })), { session });
      }
      const clauses = flattenPolicyClauses(review.policy);
      const policyUpsert = await CpoPolicySnapshotModel.updateOne(
        { id: policySnapshotId },
        { $setOnInsert: { id: policySnapshotId, cpoKey, sourceType: review.sourceType, pricingUrl: review.pricingUrl, fingerprint: policyHash, clauseCount: clauses.length, fetchedAt: review.fetchedAt, createdAt: at } },
        { upsert: true, session },
      );
      if (policyUpsert.upsertedCount && clauses.length) await CpoPolicyClauseModel.insertMany(policyRows(cpoKey, policySnapshotId, clauses), { session });
      await CpoReviewEventModel.create([{ id: reviewEventId, cpoKey, sourceType: review.sourceType, pricingUrl: review.pricingUrl, fetchedAt: review.fetchedAt, sourceUpdatedAt: review.sourceUpdatedAt, pricingSnapshotId, policySnapshotId, notes: review.notes.map(normalizeText).filter(Boolean), warnings: review.warnings.map(normalizeText).filter(Boolean), invariantViolations, createdAt: at }], { session });
      await CpoRegistryModel.updateOne(
        { cpoKey },
        { $set: { cpoName: review.cpoName, sourceType: review.sourceType, pricingUrl: review.pricingUrl, status: "active", lastSeenAt: at, latestPricingSnapshotId: pricingSnapshotId, latestPolicySnapshotId: policySnapshotId, latestReviewEventId: reviewEventId, updatedAt: at }, $setOnInsert: { cpoKey, firstSeenAt: at, createdAt: at } },
        { upsert: true, session },
      );
      return { cpoKey, reviewEventId, previousPricingSnapshotId: previous?.latestPricingSnapshotId || null, previousPolicySnapshotId: previous?.latestPolicySnapshotId || null, pricingSnapshotId, policySnapshotId, pricingChanged: Boolean(pricingUpsert.upsertedCount), policyChanged: Boolean(policyUpsert.upsertedCount), invariantViolations };
    });
  }

  async createComparisonAndNotifications(ingest: CpoPricingIngestResult): Promise<{ comparison: CpoPricingComparisonResult | null; notifications: CpoChangeNotificationCollectionItem[] }> {
    const [toPricing, toPolicy, review, registry] = await Promise.all([
      CpoPricingSnapshotModel.findOne({ id: ingest.pricingSnapshotId }).lean(), CpoPolicySnapshotModel.findOne({ id: ingest.policySnapshotId }).lean(),
      CpoReviewEventModel.findOne({ id: ingest.reviewEventId }).lean(), CpoRegistryModel.findOne({ cpoKey: ingest.cpoKey }).lean(),
    ]);
    if (!toPricing || !toPolicy || !review || !registry) return { comparison: null, notifications: [] };
    const [toLines, fromLines] = await Promise.all([
      CpoPricingLineModel.find({ pricingSnapshotId: ingest.pricingSnapshotId }).lean(),
      ingest.previousPricingSnapshotId ? CpoPricingLineModel.find({ pricingSnapshotId: ingest.previousPricingSnapshotId }).lean() : [],
    ]);
    const lineChanges = ingest.previousPricingSnapshotId ? comparePricingLines(fromLines as any, toLines as any) : [];
    const totals = summarize(lineChanges);
    const comparisonId = `comparison_${ingest.cpoKey}_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`;
    const at = nowIso();
    const comparison: CpoPriceComparisonCollectionItem = { id: comparisonId, cpoKey: ingest.cpoKey, reviewEventId: ingest.reviewEventId, fromPricingSnapshotId: ingest.previousPricingSnapshotId, toPricingSnapshotId: ingest.pricingSnapshotId, fromPolicySnapshotId: ingest.previousPolicySnapshotId, toPolicySnapshotId: ingest.policySnapshotId, hasPriceChange: Boolean(ingest.previousPricingSnapshotId && totals.changedLinesCount), hasPolicyChange: Boolean(ingest.previousPolicySnapshotId && ingest.previousPolicySnapshotId !== ingest.policySnapshotId), ...totals, createdAt: at };
    const notifications: CpoChangeNotificationCollectionItem[] = [];
    if (comparison.hasPriceChange) {
      const max = comparison.maxAbsoluteDeltaPercent;
      notifications.push({ id: `notification_${ingest.cpoKey}_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`, cpoKey: ingest.cpoKey, reviewEventId: ingest.reviewEventId, comparisonId, level: (max || 0) >= 20 ? "warning" : "info", title: `${registry.cpoName} pricing change detected`, message: `Changed lines=${comparison.changedLinesCount}, net delta=${comparison.netDeltaTlPerKwh.toFixed(2)} TL/kWh, max % change=${max == null ? "n/a" : `${max.toFixed(2)}%`}.`, acknowledgedAt: null, createdAt: at });
    }
    await withMongoTransaction(async (session) => {
      await CpoPriceComparisonModel.create([comparison], { session });
      if (lineChanges.length) await CpoComparisonLineModel.insertMany(comparisonLineRows(comparisonId, ingest.cpoKey, lineChanges), { session });
      if (notifications.length) await CpoNotificationModel.insertMany(notifications, { session });
    });
    return { comparison: { comparison, lineChanges }, notifications };
  }

  async getLatestComparisonByCpo(cpoKeyRaw: string): Promise<CpoPricingComparisonResult | null> {
    const comparison = await CpoPriceComparisonModel.findOne({ cpoKey: normalizeCpoKey(cpoKeyRaw) }).sort({ createdAt: -1, id: -1 }).lean();
    if (!comparison) return null;
    const lines = await CpoComparisonLineModel.find({ comparisonId: comparison.id }).sort({ id: 1 }).lean();
    return { comparison: clean(comparison) as unknown as CpoPriceComparisonCollectionItem, lineChanges: lines.map((line: any) => { const item = clean(line); delete (item as any).id; delete (item as any).comparisonId; delete (item as any).cpoKey; return item as CpoPriceChangeLine; }) };
  }

  async listNotifications(cpoKey?: string, includeAcknowledged = false): Promise<CpoChangeNotificationCollectionItem[]> {
    const query: Record<string, unknown> = {};
    if (normalizeText(cpoKey)) query.cpoKey = normalizeCpoKey(cpoKey);
    if (!includeAcknowledged) query.acknowledgedAt = null;
    const rows = await CpoNotificationModel.find(query).sort({ createdAt: -1, id: -1 }).lean();
    return rows.map((row) => clean(row)) as unknown as CpoChangeNotificationCollectionItem[];
  }

  async acknowledgeNotification(notificationId: string): Promise<CpoChangeNotificationCollectionItem | null> {
    const row = await CpoNotificationModel.findOneAndUpdate({ id: normalizeText(notificationId) }, { $set: { acknowledgedAt: nowIso() } }, { returnDocument: "after" }).lean();
    return row ? clean(row) as unknown as CpoChangeNotificationCollectionItem : null;
  }

  async getLatestByCpo(cpoKeyRaw: string): Promise<CpoLatestView | null> {
    const rows = await CpoRegistryModel.aggregate([
      { $match: { cpoKey: normalizeCpoKey(cpoKeyRaw) } },
      { $lookup: { from: "cpo_review_events", localField: "latestReviewEventId", foreignField: "id", as: "reviewEvent" } }, { $unwind: "$reviewEvent" },
      { $lookup: { from: "cpo_pricing_snapshots", localField: "reviewEvent.pricingSnapshotId", foreignField: "id", as: "pricingSnapshot" } }, { $unwind: "$pricingSnapshot" },
      { $lookup: { from: "cpo_pricing_lines", localField: "pricingSnapshot.id", foreignField: "pricingSnapshotId", as: "pricingLines" } },
      { $lookup: { from: "cpo_pricing_products", localField: "pricingLines.productId", foreignField: "id", as: "pricingProducts" } },
      { $lookup: { from: "cpo_policy_snapshots", localField: "reviewEvent.policySnapshotId", foreignField: "id", as: "policySnapshot" } }, { $unwind: "$policySnapshot" },
      { $lookup: { from: "cpo_policy_clauses", localField: "policySnapshot.id", foreignField: "policySnapshotId", as: "policyClauses" } },
      { $project: { _id: 0, cpo: { cpoKey: "$cpoKey", cpoName: "$cpoName", sourceType: "$sourceType", pricingUrl: "$pricingUrl", status: "$status", firstSeenAt: "$firstSeenAt", lastSeenAt: "$lastSeenAt", latestPricingSnapshotId: "$latestPricingSnapshotId", latestPolicySnapshotId: "$latestPolicySnapshotId", latestReviewEventId: "$latestReviewEventId", createdAt: "$createdAt", updatedAt: "$updatedAt" }, reviewEvent: 1, pricingSnapshot: 1, pricingProducts: 1, pricingLines: 1, policySnapshot: 1, policyClauses: 1 } },
    ]);
    return rows[0] ? rows[0] as CpoLatestView : null;
  }

  async getHistoryByCpo(cpoKeyRaw: string, limit = 20): Promise<CpoHistoryEntry[]> {
    const rows = await CpoReviewEventModel.aggregate([
      { $match: { cpoKey: normalizeCpoKey(cpoKeyRaw) } }, { $sort: { fetchedAt: -1, id: -1 } }, { $limit: Math.max(1, Math.min(Number(limit) || 20, 200)) },
      { $lookup: { from: "cpo_pricing_snapshots", localField: "pricingSnapshotId", foreignField: "id", as: "pricingSnapshot" } }, { $unwind: "$pricingSnapshot" },
      { $lookup: { from: "cpo_pricing_lines", localField: "pricingSnapshotId", foreignField: "pricingSnapshotId", as: "pricingLines" } },
      { $lookup: { from: "cpo_policy_snapshots", localField: "policySnapshotId", foreignField: "id", as: "policySnapshot" } }, { $unwind: "$policySnapshot" },
      { $lookup: { from: "cpo_policy_clauses", localField: "policySnapshotId", foreignField: "policySnapshotId", as: "policyClauses" } },
      { $project: { _id: 0, reviewEvent: { id: "$id", cpoKey: "$cpoKey", sourceType: "$sourceType", pricingUrl: "$pricingUrl", fetchedAt: "$fetchedAt", sourceUpdatedAt: "$sourceUpdatedAt", pricingSnapshotId: "$pricingSnapshotId", policySnapshotId: "$policySnapshotId", notes: "$notes", warnings: "$warnings", invariantViolations: "$invariantViolations", createdAt: "$createdAt" }, pricingSnapshot: 1, pricingLines: 1, policySnapshot: 1, policyClauses: 1 } },
    ]);
    return rows as CpoHistoryEntry[];
  }
}
