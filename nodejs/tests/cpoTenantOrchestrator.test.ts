import { afterEach, describe, expect, it, vi } from "vitest";
import type { CpoPricingReviewResult } from "../src/services/cpoPricing/types.js";
import { CpoPricingTenantOrchestrator } from "../src/services/cpoPricingEngine/tenantOrchestrator.js";
import { cpoPricingEngineService } from "../src/services/cpoPricingEngine/service.js";
import type {
  CpoChangeNotificationCollectionItem,
  CpoInvariantViolation,
  CpoPriceChangeLine,
  CpoPriceComparisonCollectionItem,
  CpoPricingIngestResult,
  CpoReviewExecutionResult,
} from "../src/services/cpoPricingEngine/types.js";

afterEach(() => {
  vi.restoreAllMocks();
});

function review(cpoKey: string): CpoPricingReviewResult {
  return {
    cpoKey,
    cpoName: cpoKey.toUpperCase(),
    sourceType: "official",
    pricingUrl: `https://example.com/${cpoKey}`,
    fetchedAt: "2026-02-25T10:00:00.000Z",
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
  };
}

function comparisonEnvelope(cpoKey: string, changed: boolean): {
  comparison: {
    comparison: CpoPriceComparisonCollectionItem;
    lineChanges: CpoPriceChangeLine[];
  };
  notifications: CpoChangeNotificationCollectionItem[];
} {
  const comparison: CpoPriceComparisonCollectionItem = {
    id: `cmp-${cpoKey}`,
    cpoKey,
    reviewEventId: `review-${cpoKey}`,
    fromPricingSnapshotId: "from-1",
    toPricingSnapshotId: "to-1",
    fromPolicySnapshotId: "policy-from-1",
    toPolicySnapshotId: "policy-to-1",
    hasPriceChange: changed,
    hasPolicyChange: false,
    totalLinesCompared: 1,
    changedLinesCount: changed ? 1 : 0,
    increasedLinesCount: changed ? 1 : 0,
    decreasedLinesCount: 0,
    addedLinesCount: 0,
    removedLinesCount: 0,
    unchangedLinesCount: changed ? 0 : 1,
    netDeltaTlPerKwh: changed ? 1.5 : 0,
    maxAbsoluteDeltaTlPerKwh: changed ? 1.5 : 0,
    maxAbsoluteDeltaPercent: changed ? 15 : 0,
    createdAt: "2026-02-25T10:01:00.000Z",
  };
  const lineChanges: CpoPriceChangeLine[] = changed
    ? [
        {
          changeType: "increase",
          categoryName: "AC Soket",
          tariffCode: "AC-01",
          connectorLabel: "AC-01",
          connectorType: "ac",
          oldPriceTlPerKwh: 10,
          newPriceTlPerKwh: 11.5,
          deltaAmountTlPerKwh: 1.5,
          deltaPercent: 15,
          absoluteDeltaTlPerKwh: 1.5,
          absoluteDeltaPercent: 15,
        },
      ]
    : [];

  const notifications: CpoChangeNotificationCollectionItem[] = changed
    ? [
        {
          id: `notification-${cpoKey}`,
          cpoKey,
          reviewEventId: `review-${cpoKey}`,
          comparisonId: `cmp-${cpoKey}`,
          level: "info",
          title: `${cpoKey} changed`,
          message: "delta",
          acknowledgedAt: null,
          createdAt: "2026-02-25T10:01:00.000Z",
        },
      ]
    : [];

  return {
    comparison: { comparison, lineChanges },
    notifications,
  };
}

describe("CpoPricingTenantOrchestrator", () => {
  it("runs tenant scraper events in parallel and persists single source of truth via aggregator", async () => {
    const invariant: CpoInvariantViolation[] = [];
    const execution: Record<string, CpoReviewExecutionResult> = {
      "tenant-a-cpo-1": {
        cpoKey: "cpo-1",
        status: "success",
        review: review("cpo-1"),
        invariantViolations: invariant,
        ingestResult: null,
        comparison: null,
        notifications: [],
      },
      "tenant-a-cpo-2": {
        cpoKey: "cpo-2",
        status: "partial",
        review: review("cpo-2"),
        invariantViolations: [
          {
            code: "line_unit_invalid",
            severity: "error",
            message: "bad unit",
            path: "lines[0].unit",
          },
        ],
        ingestResult: null,
        comparison: null,
        notifications: [],
      },
    };

    const ingests: Record<string, CpoPricingIngestResult> = {
      "cpo-1": {
        cpoKey: "cpo-1",
        reviewEventId: "review-cpo-1",
        previousPricingSnapshotId: "pricing-old-1",
        previousPolicySnapshotId: "policy-old-1",
        pricingSnapshotId: "pricing-new-1",
        policySnapshotId: "policy-new-1",
        pricingChanged: true,
        policyChanged: false,
        invariantViolations: [],
      },
      "cpo-2": {
        cpoKey: "cpo-2",
        reviewEventId: "review-cpo-2",
        previousPricingSnapshotId: "pricing-old-2",
        previousPolicySnapshotId: "policy-old-2",
        pricingSnapshotId: "pricing-new-2",
        policySnapshotId: "policy-new-2",
        pricingChanged: false,
        policyChanged: false,
        invariantViolations: [],
      },
    };

    const port = {
      async reviewSingleForScrape(tenantId: string, cpoKey: string, _strictInvariants: boolean) {
        const key = `${tenantId}-${cpoKey}`;
        if (!execution[key]) {
          throw new Error(`mock scrape fail:${key}`);
        }
        return execution[key];
      },
      async persistReviewedPayload(input: { review: CpoPricingReviewResult; invariantViolations: CpoInvariantViolation[] }) {
        const ingestResult = ingests[input.review.cpoKey];
        if (!ingestResult) {
          throw new Error(`missing ingest:${input.review.cpoKey}`);
        }
        const envelope = comparisonEnvelope(input.review.cpoKey, input.review.cpoKey === "cpo-1");
        return {
          ingestResult,
          comparison: envelope.comparison,
          notifications: envelope.notifications,
        };
      },
    };

    const orchestrator = new CpoPricingTenantOrchestrator(port);
    const result = await orchestrator.run({
      tenants: [
        { tenantId: "tenant-a", cpoKeys: ["cpo-1", "cpo-2"] },
        { tenantId: "tenant-b", cpoKeys: ["cpo-3"] },
      ],
      scraperConcurrency: 3,
      aggregatorConcurrency: 2,
    });

    expect(result.totalRequested).toBe(3);
    expect(result.totalFailed).toBe(1);
    expect(result.totalPersisted).toBe(2);
    expect(result.totalNotifications).toBe(1);
    expect(result.totalChangedLines).toBe(1);
    expect(result.maxAbsoluteDeltaPercent).toBe(15);

    const tenantA = result.tenants.find((item) => item.tenantId === "tenant-a");
    expect(tenantA?.requested).toBe(2);
    expect(tenantA?.failed).toBe(0);
    expect(tenantA?.persisted).toBe(2);
    expect(tenantA?.notifications).toBe(1);
    expect(tenantA?.changedLines).toBe(1);

    const tenantB = result.tenants.find((item) => item.tenantId === "tenant-b");
    expect(tenantB?.requested).toBe(1);
    expect(tenantB?.failed).toBe(1);
    expect(tenantB?.persisted).toBe(0);
  });

  it("uses default service-backed port and normalizes invalid tenant entries", async () => {
    const reviewSingleSpy = vi.spyOn(cpoPricingEngineService, "reviewSingle").mockImplementation(async (cpoKey) => ({
      cpoKey,
      status: "success",
      review: review(cpoKey),
      invariantViolations: [],
      ingestResult: null,
      comparison: null,
      notifications: [],
    }));

    const persistSpy = vi
      .spyOn(cpoPricingEngineService, "persistReviewedPayload")
      .mockImplementation((inputReview) => {
        const ingestResult: CpoPricingIngestResult = {
          cpoKey: inputReview.cpoKey,
          reviewEventId: `review-${inputReview.cpoKey}`,
          previousPricingSnapshotId: "pricing-old",
          previousPolicySnapshotId: "policy-old",
          pricingSnapshotId: "pricing-new",
          policySnapshotId: "policy-new",
          pricingChanged: true,
          policyChanged: false,
          invariantViolations: [],
        };
        return {
          ingestResult,
          comparison: comparisonEnvelope(inputReview.cpoKey, true).comparison,
          notifications: comparisonEnvelope(inputReview.cpoKey, true).notifications,
        };
      });

    const orchestrator = new CpoPricingTenantOrchestrator();
    const result = await orchestrator.run({
      tenants: [
        { tenantId: "tenant-a", cpoKeys: ["cpo-1", "", "   "] },
        { tenantId: " ", cpoKeys: ["cpo-x"] },
      ],
      scraperConcurrency: 0,
      aggregatorConcurrency: 0,
      strictInvariants: true,
      timeoutMs: 7000,
    });

    expect(reviewSingleSpy).toHaveBeenCalledTimes(1);
    expect(reviewSingleSpy).toHaveBeenCalledWith("cpo-1", {
      persist: false,
      strictInvariants: true,
    });
    expect(persistSpy).toHaveBeenCalledTimes(1);
    expect(result.totalRequested).toBe(1);
    expect(result.totalPersisted).toBe(1);
    expect(result.totalNotifications).toBe(1);
  });

  it("creates missing tenant summaries during event handling and ignores non-array cpoKeys", async () => {
    let tenantReads = 0;
    const dynamicTenant = {
      get tenantId() {
        tenantReads += 1;
        return tenantReads === 1 ? " " : "tenant-dynamic";
      },
      cpoKeys: ["cpo-1"],
    };

    const port = {
      async reviewSingleForScrape(_tenantId: string, cpoKey: string) {
        return {
          cpoKey,
          status: "success" as const,
          review: review(cpoKey),
          invariantViolations: [],
          ingestResult: null,
          comparison: null,
          notifications: [],
        };
      },
      async persistReviewedPayload(input: { review: CpoPricingReviewResult; invariantViolations: CpoInvariantViolation[] }) {
        const ingestResult: CpoPricingIngestResult = {
          cpoKey: input.review.cpoKey,
          reviewEventId: `review-${input.review.cpoKey}`,
          previousPricingSnapshotId: "pricing-old",
          previousPolicySnapshotId: "policy-old",
          pricingSnapshotId: "pricing-new",
          policySnapshotId: "policy-new",
          pricingChanged: false,
          policyChanged: false,
          invariantViolations: [],
        };
        return {
          ingestResult,
          comparison: comparisonEnvelope(input.review.cpoKey, false).comparison,
          notifications: [],
        };
      },
    };

    const orchestrator = new CpoPricingTenantOrchestrator(port);
    const result = await orchestrator.run({
      tenants: [
        dynamicTenant as unknown as { tenantId: string; cpoKeys: string[] },
        { tenantId: "tenant-static", cpoKeys: ("not-an-array" as unknown) as string[] },
      ],
      scraperConcurrency: 1,
      aggregatorConcurrency: 1,
    });

    const dynamic = result.tenants.find((item) => item.tenantId === "tenant-dynamic");
    const staticTenant = result.tenants.find((item) => item.tenantId === "tenant-static");
    expect(dynamic?.requested).toBe(0);
    expect(dynamic?.persisted).toBe(1);
    expect(staticTenant?.requested).toBe(0);
    expect(result.totalRequested).toBe(0);
    expect(result.totalPersisted).toBe(1);
  });

  it("aggregates a successful persistence when no comparison snapshot exists", async () => {
    const orchestrator = new CpoPricingTenantOrchestrator({
      async reviewSingleForScrape(_tenantId, cpoKey) {
        return {
          cpoKey,
          status: "success" as const,
          review: review(cpoKey),
          invariantViolations: [],
          ingestResult: null,
          comparison: null,
          notifications: [],
        };
      },
      async persistReviewedPayload(input) {
        return {
          ingestResult: {
            cpoKey: input.cpoKey,
            reviewEventId: `review-${input.cpoKey}`,
            previousPricingSnapshotId: null,
            previousPolicySnapshotId: null,
            pricingSnapshotId: `pricing-${input.cpoKey}`,
            policySnapshotId: `policy-${input.cpoKey}`,
            pricingChanged: false,
            policyChanged: false,
            invariantViolations: [],
          },
          comparison: null,
          notifications: [],
        };
      },
    });

    const result = await orchestrator.run({
      tenants: [{ tenantId: "tenant-no-baseline", cpoKeys: ["cpo-new"] }],
    });

    expect(result.totalPersisted).toBe(1);
    expect(result.totalChangedLines).toBe(0);
    expect(result.netDeltaTlPerKwh).toBe(0);
    expect(result.maxAbsoluteDeltaPercent).toBeNull();
    expect(result.sources[0]?.maxAbsoluteDeltaPercent).toBeNull();
  });
});
