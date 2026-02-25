import type { CpoPricingReviewResult } from "../cpoPricing/types.js";
import { InMemoryKafkaLikeEventBus } from "./eventBus.js";
import { cpoPricingEngineService, type CpoPricingEngineService } from "./service.js";
import type {
  CpoChangeNotificationCollectionItem,
  CpoInvariantViolation,
  CpoPricingComparisonResult,
  CpoPricingIngestResult,
  CpoReviewExecutionResult,
  CpoTenantPipelineRunRequest,
  CpoTenantPipelineRunResult,
  CpoTenantPipelineSourceSummary,
  CpoTenantPipelineTenantSummary,
} from "./types.js";

interface ScrapeRequestedEvent {
  tenantId: string;
  cpoKey: string;
  strictInvariants: boolean;
}

interface ScrapeCompletedEvent {
  tenantId: string;
  cpoKey: string;
  review: CpoPricingReviewResult;
  invariantViolations: CpoInvariantViolation[];
  status: "success" | "partial";
}

interface ScrapeFailedEvent {
  tenantId: string;
  cpoKey: string;
  error: string;
}

interface AggregationCompletedEvent {
  tenantId: string;
  cpoKey: string;
  ingestResult: CpoPricingIngestResult;
  comparison: CpoPricingComparisonResult | null;
  notifications: CpoChangeNotificationCollectionItem[];
  status: "success" | "partial";
}

export interface CpoPricingTenantOrchestratorPort {
  reviewSingleForScrape(tenantId: string, cpoKey: string, strictInvariants: boolean): Promise<CpoReviewExecutionResult>;
  persistReviewedPayload(input: {
    tenantId: string;
    cpoKey: string;
    review: CpoPricingReviewResult;
    invariantViolations: CpoInvariantViolation[];
  }): Promise<{
    ingestResult: CpoPricingIngestResult;
    comparison: CpoPricingComparisonResult | null;
    notifications: CpoChangeNotificationCollectionItem[];
  }>;
}

class AsyncMutex {
  private chain: Promise<unknown> = Promise.resolve();

  async runExclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = async () => task();
    const next = this.chain.then(run, run);
    this.chain = next.then(() => undefined, () => undefined);
    return next;
  }
}

function normalizeTenantSummary(tenantId: string): CpoTenantPipelineTenantSummary {
  return {
    tenantId,
    requested: 0,
    scraped: 0,
    persisted: 0,
    failed: 0,
    partial: 0,
    notifications: 0,
    changedLines: 0,
    netDeltaTlPerKwh: 0,
  };
}

function normalizeText(raw: string): string {
  return String(raw || "")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeTenantId(raw: string): string {
  return normalizeText(raw);
}

function normalizeTenantIdSafe(raw: string): string {
  return normalizeTenantId(raw) || "default";
}

function ensureTenantMap(
  tenants: CpoTenantPipelineRunRequest["tenants"],
): Map<string, CpoTenantPipelineTenantSummary> {
  const map = new Map<string, CpoTenantPipelineTenantSummary>();
  for (const tenant of tenants) {
    const tenantId = normalizeTenantId(String(tenant?.tenantId || ""));
    if (!tenantId) continue;
    if (!map.has(tenantId)) {
      map.set(tenantId, normalizeTenantSummary(tenantId));
    }
    const entry = map.get(tenantId)!;
    entry.requested += Array.isArray(tenant.cpoKeys)
      ? tenant.cpoKeys.map((key) => normalizeText(String(key || ""))).filter(Boolean).length
      : 0;
  }
  return map;
}

function getOrCreateTenantSummary(
  map: Map<string, CpoTenantPipelineTenantSummary>,
  tenantIdRaw: string,
): CpoTenantPipelineTenantSummary {
  const tenantId = normalizeTenantIdSafe(tenantIdRaw);
  if (!map.has(tenantId)) {
    map.set(tenantId, normalizeTenantSummary(tenantId));
  }
  return map.get(tenantId)!;
}

function sourceSummaryKey(tenantIdRaw: string, cpoKeyRaw: string): string {
  return `${normalizeTenantIdSafe(tenantIdRaw)}::${normalizeText(String(cpoKeyRaw || "")).toLowerCase()}`;
}

function getOrCreateSourceSummary(
  map: Map<string, CpoTenantPipelineSourceSummary>,
  tenantIdRaw: string,
  cpoKeyRaw: string,
): CpoTenantPipelineSourceSummary {
  const tenantId = normalizeTenantIdSafe(tenantIdRaw);
  const cpoKey = normalizeText(String(cpoKeyRaw || "")).toLowerCase();
  const key = sourceSummaryKey(tenantId, cpoKey);
  if (!map.has(key)) {
    map.set(key, {
      tenantId,
      cpoKey,
      status: "failed",
      persisted: false,
      notifications: 0,
      changedLines: 0,
      netDeltaTlPerKwh: 0,
      maxAbsoluteDeltaPercent: null,
      error: null,
    });
  }
  return map.get(key)!;
}

function toRunResult(
  startedAt: string,
  tenantMap: Map<string, CpoTenantPipelineTenantSummary>,
  sourceMap: Map<string, CpoTenantPipelineSourceSummary>,
  maxAbsoluteDeltaPercent: number | null,
): CpoTenantPipelineRunResult {
  const tenants = [...tenantMap.values()].sort((a, b) => a.tenantId.localeCompare(b.tenantId));
  const sources = [...sourceMap.values()].sort((a, b) => {
    const tenantDiff = a.tenantId.localeCompare(b.tenantId);
    if (tenantDiff !== 0) return tenantDiff;
    return a.cpoKey.localeCompare(b.cpoKey);
  });
  const totalRequested = tenants.reduce((acc, item) => acc + item.requested, 0);
  const totalScraped = tenants.reduce((acc, item) => acc + item.scraped, 0);
  const totalPersisted = tenants.reduce((acc, item) => acc + item.persisted, 0);
  const totalFailed = tenants.reduce((acc, item) => acc + item.failed, 0);
  const totalPartial = tenants.reduce((acc, item) => acc + item.partial, 0);
  const totalNotifications = tenants.reduce((acc, item) => acc + item.notifications, 0);
  const totalChangedLines = tenants.reduce((acc, item) => acc + item.changedLines, 0);
  const netDeltaTlPerKwh = Number(tenants.reduce((acc, item) => acc + item.netDeltaTlPerKwh, 0).toFixed(6));
  return {
    startedAt,
    finishedAt: new Date().toISOString(),
    totalRequested,
    totalScraped,
    totalPersisted,
    totalFailed,
    totalPartial,
    totalNotifications,
    totalChangedLines,
    netDeltaTlPerKwh,
    maxAbsoluteDeltaPercent,
    tenants,
    sources,
  };
}

class DefaultOrchestratorPort implements CpoPricingTenantOrchestratorPort {
  constructor(private readonly service: CpoPricingEngineService) {}

  async reviewSingleForScrape(
    _tenantId: string,
    cpoKey: string,
    strictInvariants: boolean,
  ): Promise<CpoReviewExecutionResult> {
    return this.service.reviewSingle(cpoKey, {
      persist: false,
      strictInvariants,
    });
  }

  async persistReviewedPayload(input: {
    tenantId: string;
    cpoKey: string;
    review: CpoPricingReviewResult;
    invariantViolations: CpoInvariantViolation[];
  }): Promise<{
    ingestResult: CpoPricingIngestResult;
    comparison: CpoPricingComparisonResult | null;
    notifications: CpoChangeNotificationCollectionItem[];
  }> {
    return this.service.persistReviewedPayload(input.review, input.invariantViolations);
  }
}

export class CpoPricingTenantOrchestrator {
  private readonly port: CpoPricingTenantOrchestratorPort;

  constructor(port?: CpoPricingTenantOrchestratorPort) {
    this.port = port || new DefaultOrchestratorPort(cpoPricingEngineService);
  }

  async run(request: CpoTenantPipelineRunRequest): Promise<CpoTenantPipelineRunResult> {
    const startedAt = new Date().toISOString();
    const scraperConcurrency = Math.max(1, Math.floor(Number(request.scraperConcurrency || 4)));
    const aggregatorConcurrency = Math.max(1, Math.floor(Number(request.aggregatorConcurrency || 2)));
    const strictInvariants = Boolean(request.strictInvariants);
    const timeoutMs = Math.max(5_000, Math.floor(Number(request.timeoutMs || 120_000)));
    const tenants = Array.isArray(request.tenants) ? request.tenants : [];

    const tenantMap = ensureTenantMap(tenants);
    const sourceMap = new Map<string, CpoTenantPipelineSourceSummary>();
    const bus = new InMemoryKafkaLikeEventBus();
    const commitMutex = new AsyncMutex();
    let maxAbsoluteDeltaPercent: number | null = null;

    bus.subscribe<ScrapeRequestedEvent>({
      topic: "pricing.scrape.requested",
      groupId: "scraper-workers",
      concurrency: scraperConcurrency,
      handler: async (event) => {
        const payload = event.payload;
        try {
          const sourceSummary = getOrCreateSourceSummary(sourceMap, payload.tenantId, payload.cpoKey);
          sourceSummary.error = null;
          const result = await this.port.reviewSingleForScrape(payload.tenantId, payload.cpoKey, payload.strictInvariants);
          await bus.publish<ScrapeCompletedEvent>("pricing.scrape.completed", payload.tenantId, {
            tenantId: payload.tenantId,
            cpoKey: payload.cpoKey,
            review: result.review,
            invariantViolations: result.invariantViolations,
            status: result.status === "partial" ? "partial" : "success",
          });
        } catch (error) {
          await bus.publish<ScrapeFailedEvent>("pricing.scrape.failed", payload.tenantId, {
            tenantId: payload.tenantId,
            cpoKey: payload.cpoKey,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      },
    });

    bus.subscribe<ScrapeCompletedEvent>({
      topic: "pricing.scrape.completed",
      groupId: "aggregator-workers",
      concurrency: aggregatorConcurrency,
      handler: async (event) => {
        const payload = event.payload;
        const sourceSummary = getOrCreateSourceSummary(sourceMap, payload.tenantId, payload.cpoKey);
        const persisted = await commitMutex.runExclusive(async () =>
          this.port.persistReviewedPayload({
            tenantId: payload.tenantId,
            cpoKey: payload.cpoKey,
            review: payload.review,
            invariantViolations: payload.invariantViolations,
          }),
        );

        await bus.publish<AggregationCompletedEvent>("pricing.aggregation.completed", payload.tenantId, {
          tenantId: payload.tenantId,
          cpoKey: payload.cpoKey,
          ingestResult: persisted.ingestResult,
          comparison: persisted.comparison,
          notifications: persisted.notifications,
            status: payload.status,
          });

        sourceSummary.status = payload.status;
        sourceSummary.persisted = true;
        sourceSummary.notifications = persisted.notifications.length;
        sourceSummary.changedLines = persisted.comparison?.comparison.changedLinesCount || 0;
        sourceSummary.netDeltaTlPerKwh = persisted.comparison?.comparison.netDeltaTlPerKwh || 0;
        sourceSummary.maxAbsoluteDeltaPercent = persisted.comparison?.comparison.maxAbsoluteDeltaPercent ?? null;
        sourceSummary.error = null;

        for (const notification of persisted.notifications) {
          await bus.publish<CpoChangeNotificationCollectionItem>(
            "pricing.notification.created",
            payload.tenantId,
            notification,
          );
        }
      },
    });

    bus.subscribe<ScrapeFailedEvent>({
      topic: "pricing.scrape.failed",
      groupId: "tenant-failure-summary",
      handler: async (event) => {
        const payload = event.payload;
        const summary = getOrCreateTenantSummary(tenantMap, payload.tenantId);
        summary.failed += 1;
        const sourceSummary = getOrCreateSourceSummary(sourceMap, payload.tenantId, payload.cpoKey);
        sourceSummary.status = "failed";
        sourceSummary.persisted = false;
        sourceSummary.notifications = 0;
        sourceSummary.changedLines = 0;
        sourceSummary.netDeltaTlPerKwh = 0;
        sourceSummary.maxAbsoluteDeltaPercent = null;
        sourceSummary.error = payload.error;
      },
    });

    bus.subscribe<AggregationCompletedEvent>({
      topic: "pricing.aggregation.completed",
      groupId: "tenant-summary",
      handler: async (event) => {
        const payload = event.payload;
        const summary = getOrCreateTenantSummary(tenantMap, payload.tenantId);
        summary.scraped += 1;
        summary.persisted += 1;
        if (payload.status === "partial") {
          summary.partial += 1;
        }

        const changedLines = payload.comparison?.comparison.changedLinesCount || 0;
        const netDelta = payload.comparison?.comparison.netDeltaTlPerKwh || 0;
        const deltaPercent = payload.comparison?.comparison.maxAbsoluteDeltaPercent ?? null;
        summary.changedLines += changedLines;
        summary.netDeltaTlPerKwh = Number((summary.netDeltaTlPerKwh + netDelta).toFixed(6));
        if (deltaPercent !== null) {
          if (maxAbsoluteDeltaPercent === null) {
            maxAbsoluteDeltaPercent = deltaPercent;
          } else {
            maxAbsoluteDeltaPercent = Math.max(maxAbsoluteDeltaPercent, deltaPercent);
          }
        }
      },
    });

    bus.subscribe<CpoChangeNotificationCollectionItem>({
      topic: "pricing.notification.created",
      groupId: "tenant-notification-summary",
      handler: async (event) => {
        const summary = getOrCreateTenantSummary(tenantMap, event.key);
        summary.notifications += 1;
      },
    });

    for (const tenant of tenants) {
      const tenantId = normalizeTenantId(String(tenant?.tenantId || ""));
      if (!tenantId) continue;
      const cpoKeys = Array.isArray(tenant.cpoKeys) ? tenant.cpoKeys : [];
      for (const rawCpoKey of cpoKeys) {
        const cpoKey = normalizeText(String(rawCpoKey || "")).toLowerCase();
        if (!cpoKey) continue;
        getOrCreateSourceSummary(sourceMap, tenantId, cpoKey);
        await bus.publish<ScrapeRequestedEvent>("pricing.scrape.requested", tenantId, {
          tenantId,
          cpoKey,
          strictInvariants,
        });
      }
    }

    await bus.waitForIdle(timeoutMs);
    return toRunResult(startedAt, tenantMap, sourceMap, maxAbsoluteDeltaPercent);
  }
}
