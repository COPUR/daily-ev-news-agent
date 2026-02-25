import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { CpoPricingReviewResult } from "../src/services/cpoPricing/types.js";
import { CpoPricingNoSqlRepository } from "../src/services/cpoPricingEngine/repository.js";
import { CpoPricingEngineService } from "../src/services/cpoPricingEngine/service.js";
import type { CpoSourceConfigSeedItem } from "../src/services/cpoPricingEngine/types.js";
import { reviewCpoPricing } from "../src/services/cpoPricing/index.js";

vi.mock("../src/services/cpoPricing/index.js", () => ({
  listCanonicalCpoReviewers: vi.fn(() => ["mock-one", "mock-two"]),
  listSupportedCpoReviewers: vi.fn(() => ["mock-one", "mock-two"]),
  reviewCpoPricing: vi.fn(async (cpoKey: string) => {
    if (cpoKey === "mock-two") {
      throw new Error("mock-two failed");
    }
    return {
      cpoKey,
      cpoName: "Mock One",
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
          unitPriceTlPerKwh: 9.99,
          powerKwMin: null,
          powerKwMax: null,
          currency: "TRY",
          unit: "TL/kWh",
        },
      ],
      policy: {
        clauses: {
          prereq: {
            key: "prereq",
            title: "Prerequisite",
            text: "Mock prereq",
          },
        },
      },
      notes: [],
      warnings: [],
    } satisfies CpoPricingReviewResult;
  }),
}));

type TestContext = {
  tmpDir: string;
  storePath: string;
};

const contexts: TestContext[] = [];

function createContext(): TestContext {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ev-agent-cpo-pricing-engine-service-"));
  const storePath = path.join(tmpDir, "cpo_pricing_engine.json");
  const context = { tmpDir, storePath };
  contexts.push(context);
  return context;
}

afterAll(() => {
  for (const context of contexts) {
    fs.rmSync(context.tmpDir, { recursive: true, force: true });
  }
});

describe("CpoPricingEngineService", () => {
  const sourceSeeds: CpoSourceConfigSeedItem[] = [
    {
      cpoKey: "mock-one",
      cpoName: "Mock One",
      legalNameShort: "Mock One Enerji A.S.",
      tenantId: "mock-one",
      enabled: true,
      priority: 10,
      scraperKey: "mock-one",
      sourceType: "official",
      targetUrlHint: "https://example.com/mock-one",
    },
    {
      cpoKey: "mock-two",
      cpoName: "Mock Two",
      legalNameShort: "Mock Two Enerji A.S.",
      tenantId: "mock-two",
      enabled: true,
      priority: 20,
      scraperKey: "mock-two",
      sourceType: "official",
      targetUrlHint: "https://example.com/mock-two",
    },
  ];

  beforeEach(() => {
    vi.mocked(reviewCpoPricing).mockClear();
  });

  it("reviews in batch with failure isolation and persists successful records", async () => {
    const context = createContext();
    const repository = new CpoPricingNoSqlRepository(context.storePath);
    const service = new CpoPricingEngineService(repository, () => sourceSeeds);

    const result = await service.reviewBatch(["mock-one", "mock-two"], {
      persist: true,
      strictInvariants: true,
    });

    expect(result.total).toBe(2);
    expect(result.success).toBe(1);
    expect(result.partial).toBe(0);
    expect(result.failed).toBe(1);
    expect(result.items.find((item) => item.cpoKey === "mock-two")?.error).toContain("mock-two failed");
    expect(result.items.find((item) => item.cpoKey === "mock-one")?.comparison).toBeTruthy();
    expect(result.items.find((item) => item.cpoKey === "mock-one")?.notifications).toEqual([]);

    const stats = repository.getStats();
    expect(stats.cpoCount).toBe(1);
    expect(stats.reviewEventCount).toBe(1);
    expect(stats.comparisonCount).toBe(1);

    const latestRows = service.buildLatestResults({ includeDisabled: true });
    const mockOne = latestRows.find((item) => item.cpoKey === "mock-one");
    expect(mockOne).toBeTruthy();
    expect(mockOne?.legalNameShort).toBe("Mock One Enerji A.S.");
    expect(mockOne?.productId).toBe("mock_one_ac_01");
    expect(mockOne?.productName).toBe("AC-01");
    expect(mockOne?.productCategory).toBe("AC Soket");
    expect(mockOne?.priceTlPerKwh).toBe(9.99);
    expect(mockOne?.unit).toBe("TL/kWh");
    expect(mockOne?.notesSummary).toContain("Mock prereq");
  });

  it("builds pipeline plan as one scraper tenant per CPO", () => {
    const context = createContext();
    const repository = new CpoPricingNoSqlRepository(context.storePath);
    const service = new CpoPricingEngineService(repository, () => sourceSeeds);

    const sourceConfigs = service.listSourceConfigs({ includeDisabled: true });
    expect(sourceConfigs).toHaveLength(2);
    expect(sourceConfigs.every((item) => item.tenantId === item.cpoKey)).toBe(true);

    const plan = service.buildPipelinePlan({ includeDisabled: true });
    expect(plan.tenants).toHaveLength(2);
    expect(plan.tenants.every((tenant) => tenant.cpoKeys.length === 1)).toBe(true);
    expect(plan.tenants.map((tenant) => tenant.tenantId).sort()).toEqual(["mock-one", "mock-two"]);
    expect(plan.tenants.map((tenant) => tenant.cpoKeys[0]).sort()).toEqual(["mock-one", "mock-two"]);
  });
});
