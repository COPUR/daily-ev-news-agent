import type {
  CpoPolicy,
  CpoPolicyClause,
  CpoPolicyClauseKey,
  CpoPriceSourceType,
  CpoPricingReviewResult,
  CpoTariffLine,
} from "../cpoPricing/types.js";

export type CpoInvariantSeverity = "error" | "warning";
export type CpoIngestStatus = "success" | "partial" | "failed";
export type CpoPriceChangeType = "increase" | "decrease" | "added" | "removed" | "unchanged";
export type CpoNotificationLevel = "info" | "warning";

export interface CpoInvariantViolation {
  code: string;
  severity: CpoInvariantSeverity;
  message: string;
  path: string;
}

export interface CpoRegistryCollectionItem {
  cpoKey: string;
  cpoName: string;
  sourceType: CpoPriceSourceType;
  pricingUrl: string;
  status: "active" | "researching";
  firstSeenAt: string;
  lastSeenAt: string;
  latestPricingSnapshotId: string | null;
  latestPolicySnapshotId: string | null;
  latestReviewEventId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CpoPricingSnapshotCollectionItem {
  id: string;
  cpoKey: string;
  sourceType: CpoPriceSourceType;
  pricingUrl: string;
  fingerprint: string;
  lineCount: number;
  fetchedAt: string;
  sourceUpdatedAt: string | null;
  createdAt: string;
}

export interface CpoPricingProductCollectionItem {
  id: string;
  cpoKey: string;
  productName: string;
  productCategory: string;
  productDescription: string | null;
  connectorType: "ac" | "dc" | "other";
  createdAt: string;
  updatedAt: string;
}

export interface CpoPricingLineCollectionItem extends CpoTariffLine {
  id: string;
  cpoKey: string;
  pricingSnapshotId: string;
  productId: string;
}

export interface CpoPolicySnapshotCollectionItem {
  id: string;
  cpoKey: string;
  sourceType: CpoPriceSourceType;
  pricingUrl: string;
  fingerprint: string;
  clauseCount: number;
  fetchedAt: string;
  createdAt: string;
}

export interface CpoPolicyClauseCollectionItem extends CpoPolicyClause {
  id: string;
  cpoKey: string;
  policySnapshotId: string;
  clauseKey: CpoPolicyClauseKey;
}

export interface CpoReviewEventCollectionItem {
  id: string;
  cpoKey: string;
  sourceType: CpoPriceSourceType;
  pricingUrl: string;
  fetchedAt: string;
  sourceUpdatedAt: string | null;
  pricingSnapshotId: string;
  policySnapshotId: string;
  notes: string[];
  warnings: string[];
  invariantViolations: CpoInvariantViolation[];
  createdAt: string;
}

export interface CpoPriceComparisonCollectionItem {
  id: string;
  cpoKey: string;
  reviewEventId: string;
  fromPricingSnapshotId: string | null;
  toPricingSnapshotId: string;
  fromPolicySnapshotId: string | null;
  toPolicySnapshotId: string;
  hasPriceChange: boolean;
  hasPolicyChange: boolean;
  totalLinesCompared: number;
  changedLinesCount: number;
  increasedLinesCount: number;
  decreasedLinesCount: number;
  addedLinesCount: number;
  removedLinesCount: number;
  unchangedLinesCount: number;
  netDeltaTlPerKwh: number;
  maxAbsoluteDeltaTlPerKwh: number;
  maxAbsoluteDeltaPercent: number | null;
  createdAt: string;
}

export interface CpoPriceComparisonLineCollectionItem {
  id: string;
  comparisonId: string;
  cpoKey: string;
  changeType: CpoPriceChangeType;
  categoryName: string;
  tariffCode: string;
  connectorLabel: string;
  connectorType: "ac" | "dc" | "other";
  oldPriceTlPerKwh: number | null;
  newPriceTlPerKwh: number | null;
  deltaAmountTlPerKwh: number | null;
  deltaPercent: number | null;
  absoluteDeltaTlPerKwh: number;
  absoluteDeltaPercent: number | null;
}

export interface CpoChangeNotificationCollectionItem {
  id: string;
  cpoKey: string;
  reviewEventId: string;
  comparisonId: string;
  level: CpoNotificationLevel;
  title: string;
  message: string;
  acknowledgedAt: string | null;
  createdAt: string;
}

export interface CpoSourceConfigCollectionItem {
  id: string;
  cpoKey: string;
  cpoName: string;
  legalNameShort: string | null;
  tenantId: string;
  enabled: boolean;
  priority: number;
  scraperKey: string;
  sourceType: CpoPriceSourceType;
  targetUrlHint: string | null;
  licenseNumber?: string | null;
  licenseStatus?: "active" | null;
  registeredBrands?: string[];
  catalogAuthority?: "epdk" | null;
  lastRunAt: string | null;
  lastRunStatus: CpoIngestStatus | null;
  lastRunMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CpoSourceConfigUpsertInput {
  cpoName?: string;
  legalNameShort?: string | null;
  tenantId?: string;
  enabled?: boolean;
  priority?: number;
  scraperKey?: string;
  sourceType?: CpoPriceSourceType;
  targetUrlHint?: string | null;
}

export interface CpoSourceConfigListFilters {
  tenantId?: string;
  includeDisabled?: boolean;
  cpoKeys?: string[];
  supportedCpoKeys?: string[];
}

export interface CpoSourceConfigSeedItem {
  cpoKey: string;
  cpoName: string;
  legalNameShort: string | null;
  tenantId: string;
  enabled: boolean;
  priority: number;
  scraperKey: string;
  sourceType: CpoPriceSourceType;
  targetUrlHint: string | null;
  licenseNumber?: string | null;
  licenseStatus?: "active" | null;
  registeredBrands?: string[];
  catalogAuthority?: "epdk" | null;
}

export interface CpoPricingEngineCollections {
  cpoSourceConfigs: CpoSourceConfigCollectionItem[];
  cpoRegistry: CpoRegistryCollectionItem[];
  pricingSnapshots: CpoPricingSnapshotCollectionItem[];
  pricingProducts: CpoPricingProductCollectionItem[];
  pricingLines: CpoPricingLineCollectionItem[];
  policySnapshots: CpoPolicySnapshotCollectionItem[];
  policyClauses: CpoPolicyClauseCollectionItem[];
  reviewEvents: CpoReviewEventCollectionItem[];
  priceComparisons: CpoPriceComparisonCollectionItem[];
  comparisonLines: CpoPriceComparisonLineCollectionItem[];
  notifications: CpoChangeNotificationCollectionItem[];
}

export interface CpoPricingEngineDatabase {
  schemaVersion: number;
  schemaName: "cpo_pricing_engine/v1" | "cpo_pricing_engine/v2";
  normalizationModel: "3NF-inspired";
  createdAt: string;
  updatedAt: string;
  collections: CpoPricingEngineCollections;
}

export interface CpoPricingIngestResult {
  cpoKey: string;
  reviewEventId: string;
  previousPricingSnapshotId: string | null;
  previousPolicySnapshotId: string | null;
  pricingSnapshotId: string;
  policySnapshotId: string;
  pricingChanged: boolean;
  policyChanged: boolean;
  invariantViolations: CpoInvariantViolation[];
}

export interface CpoPriceChangeLine {
  changeType: CpoPriceChangeType;
  categoryName: string;
  tariffCode: string;
  connectorLabel: string;
  connectorType: "ac" | "dc" | "other";
  oldPriceTlPerKwh: number | null;
  newPriceTlPerKwh: number | null;
  deltaAmountTlPerKwh: number | null;
  deltaPercent: number | null;
  absoluteDeltaTlPerKwh: number;
  absoluteDeltaPercent: number | null;
}

export interface CpoPricingComparisonResult {
  comparison: CpoPriceComparisonCollectionItem;
  lineChanges: CpoPriceChangeLine[];
}

export interface CpoLatestView {
  cpo: CpoRegistryCollectionItem;
  reviewEvent: CpoReviewEventCollectionItem;
  pricingSnapshot: CpoPricingSnapshotCollectionItem;
  pricingProducts: CpoPricingProductCollectionItem[];
  pricingLines: CpoPricingLineCollectionItem[];
  policySnapshot: CpoPolicySnapshotCollectionItem;
  policyClauses: CpoPolicyClauseCollectionItem[];
}

export interface CpoHistoryEntry {
  reviewEvent: CpoReviewEventCollectionItem;
  pricingSnapshot: CpoPricingSnapshotCollectionItem;
  pricingLines: CpoPricingLineCollectionItem[];
  policySnapshot: CpoPolicySnapshotCollectionItem;
  policyClauses: CpoPolicyClauseCollectionItem[];
}

export interface CpoRegistrySummary {
  cpo: CpoRegistryCollectionItem;
  pricingSnapshotCount: number;
  policySnapshotCount: number;
  reviewEventCount: number;
}

export interface CpoPricingEngineStats {
  storagePath: string;
  sourceConfigCount: number;
  cpoCount: number;
  pricingSnapshotCount: number;
  pricingProductCount: number;
  pricingLineCount: number;
  policySnapshotCount: number;
  policyClauseCount: number;
  reviewEventCount: number;
  comparisonCount: number;
  comparisonLineCount: number;
  notificationCount: number;
  updatedAt: string;
}

export interface CpoReviewExecutionResult {
  cpoKey: string;
  status: CpoIngestStatus;
  review: CpoPricingReviewResult;
  invariantViolations: CpoInvariantViolation[];
  ingestResult: CpoPricingIngestResult | null;
  comparison: CpoPricingComparisonResult | null;
  notifications: CpoChangeNotificationCollectionItem[];
}

export interface CpoBatchReviewItem {
  cpoKey: string;
  status: CpoIngestStatus;
  review: CpoPricingReviewResult | null;
  invariantViolations: CpoInvariantViolation[];
  ingestResult: CpoPricingIngestResult | null;
  comparison: CpoPricingComparisonResult | null;
  notifications: CpoChangeNotificationCollectionItem[];
  error: string | null;
}

export interface CpoBatchReviewResult {
  startedAt: string;
  finishedAt: string;
  cpoKeys: string[];
  total: number;
  success: number;
  partial: number;
  failed: number;
  items: CpoBatchReviewItem[];
}

export interface CpoReviewOptions {
  persist?: boolean;
  strictInvariants?: boolean;
}

export interface CpoTenantDefinition {
  tenantId: string;
  cpoKeys: string[];
}

export interface CpoTenantPipelineRunRequest {
  tenants: CpoTenantDefinition[];
  scraperConcurrency?: number;
  aggregatorConcurrency?: number;
  strictInvariants?: boolean;
  timeoutMs?: number;
}

export interface CpoTenantPipelineTenantSummary {
  tenantId: string;
  requested: number;
  scraped: number;
  persisted: number;
  failed: number;
  partial: number;
  notifications: number;
  changedLines: number;
  netDeltaTlPerKwh: number;
}

export interface CpoTenantPipelineRunResult {
  startedAt: string;
  finishedAt: string;
  totalRequested: number;
  totalScraped: number;
  totalPersisted: number;
  totalFailed: number;
  totalPartial: number;
  totalNotifications: number;
  totalChangedLines: number;
  netDeltaTlPerKwh: number;
  maxAbsoluteDeltaPercent: number | null;
  tenants: CpoTenantPipelineTenantSummary[];
  sources: CpoTenantPipelineSourceSummary[];
}

export interface CpoTenantPipelineSourceSummary {
  tenantId: string;
  cpoKey: string;
  status: CpoIngestStatus;
  persisted: boolean;
  notifications: number;
  changedLines: number;
  netDeltaTlPerKwh: number;
  maxAbsoluteDeltaPercent: number | null;
  error: string | null;
}

export interface CpoPipelinePlan {
  generatedAt: string;
  totalEnabledSources: number;
  tenants: CpoTenantDefinition[];
  sourceConfigs: CpoSourceConfigCollectionItem[];
}

export interface CpoLatestResultRow {
  cpoKey: string;
  cpoName: string;
  legalNameShort: string | null;
  tenantId: string;
  enabled: boolean;
  priority: number;
  sourceType: CpoPriceSourceType;
  pricingUrl: string | null;
  productId: string;
  productName: string;
  productCategory: string;
  productDescription: string | null;
  connectorType: "ac" | "dc" | "other";
  connectorLabel: string;
  tariffCode: string;
  categoryName: string;
  unit: string | null;
  priceTlPerKwh: number | null;
  notesSummary: string;
  lastRunAt: string | null;
  lastRunStatus: CpoIngestStatus | null;
  latestFetchedAt: string | null;
  latestComparisonAt: string | null;
  changedLinesCount: number;
  maxAbsoluteDeltaPercent: number | null;
  netDeltaTlPerKwh: number;
  notificationOpenCount: number;
}

export type FlatPolicyClause = {
  clauseKey: CpoPolicyClauseKey;
  clause: CpoPolicyClause;
};

export interface CpoSchemaDescriptor {
  schemaVersion: number;
  schemaName: string;
  normalizationModel: string;
  collections: Array<{
    name: string;
    purpose: string;
    primaryKey: string;
    foreignKeys: string[];
  }>;
}

export interface CpoReviewPayload {
  review: CpoPricingReviewResult;
  policy: CpoPolicy;
  lines: CpoTariffLine[];
}
