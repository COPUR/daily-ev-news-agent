import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { CpoPricingReviewResult } from "../src/services/cpoPricing/types.js";
import { CpoPricingNoSqlRepository } from "../src/services/cpoPricingEngine/repository.js";

type TestContext = {
  tmpDir: string;
  storePath: string;
};

const contexts: TestContext[] = [];

function createContext(): TestContext {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ev-agent-cpo-pricing-engine-"));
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

function createReview(overrides?: Partial<CpoPricingReviewResult>): CpoPricingReviewResult {
  const base: CpoPricingReviewResult = {
    cpoKey: "solarsarj",
    cpoName: "SolarSarj",
    sourceType: "official",
    pricingUrl: "https://solarsarj.org/fiyatlar/",
    fetchedAt: "2026-02-25T10:00:00.000Z",
    sourceUpdatedAt: "2026-02-24T08:00:00.000Z",
    lines: [
      {
        categoryName: "AC Soket",
        tariffCode: "AC-01",
        connectorLabel: "AC-01",
        connectorType: "ac",
        unitPriceTlPerKwh: 8.69,
        powerKwMin: 10,
        powerKwMax: 20,
        currency: "TRY",
        unit: "TL/kWh",
      },
      {
        categoryName: "DC Soket",
        tariffCode: "DC CCS-01",
        connectorLabel: "DC CCS-01",
        connectorType: "dc",
        unitPriceTlPerKwh: 9.89,
        powerKwMin: 30,
        powerKwMax: 40,
        currency: "TRY",
        unit: "TL/kWh",
      },
    ],
    policy: {
      clauses: {
        prereq: {
          key: "prereq",
          title: "Prerequisite",
          text: "Misafir kullanıcı işlem başına 950 TL depozito ile işlem yapar.",
          attributes: { guest_deposit_tl: 950 },
        },
        penalty: {
          key: "penalty",
          title: "Penalty",
          text: "15 dakika sonrası her dakika için 7 TL idle fee uygulanır.",
          attributes: { idle_grace_minutes: 15, idle_fee_tl_per_minute: 7 },
        },
      },
    },
    notes: ["guest_deposit_tl:950"],
    warnings: [],
  };
  return {
    ...base,
    ...overrides,
    lines: overrides?.lines ?? base.lines,
    policy: overrides?.policy ?? base.policy,
    notes: overrides?.notes ?? base.notes,
    warnings: overrides?.warnings ?? base.warnings,
  };
}

describe("CpoPricingNoSqlRepository", () => {
  let repo: CpoPricingNoSqlRepository;

  beforeEach(() => {
    const context = createContext();
    repo = new CpoPricingNoSqlRepository(context.storePath);
  });

  it("persists review into normalized collections and deduplicates unchanged snapshots", () => {
    const first = repo.ingestReview(createReview(), []);
    expect(first.pricingChanged).toBe(true);
    expect(first.policyChanged).toBe(true);
    expect(first.previousPricingSnapshotId).toBeNull();
    const firstComparison = repo.createComparisonAndNotifications(first);
    expect(firstComparison.comparison?.comparison.hasPriceChange).toBe(false);
    expect(firstComparison.notifications).toHaveLength(0);

    const second = repo.ingestReview(
      createReview({
        fetchedAt: "2026-02-25T11:00:00.000Z",
      }),
      [],
    );
    expect(second.pricingChanged).toBe(false);
    expect(second.policyChanged).toBe(false);
    const secondComparison = repo.createComparisonAndNotifications(second);
    expect(secondComparison.comparison?.comparison.hasPriceChange).toBe(false);
    expect(secondComparison.comparison?.comparison.changedLinesCount).toBe(0);

    const third = repo.ingestReview(
      createReview({
        fetchedAt: "2026-02-25T12:00:00.000Z",
        lines: [
          {
            categoryName: "AC Soket",
            tariffCode: "AC-01",
            connectorLabel: "AC-01",
            connectorType: "ac",
            unitPriceTlPerKwh: 8.99,
            powerKwMin: 10,
            powerKwMax: 20,
            currency: "TRY",
            unit: "TL/kWh",
          },
          {
            categoryName: "DC Soket",
            tariffCode: "DC CCS-01",
            connectorLabel: "DC CCS-01",
            connectorType: "dc",
            unitPriceTlPerKwh: 9.89,
            powerKwMin: 30,
            powerKwMax: 40,
            currency: "TRY",
            unit: "TL/kWh",
          },
        ],
      }),
      [],
    );
    expect(third.pricingChanged).toBe(true);
    expect(third.policyChanged).toBe(false);
    const thirdComparison = repo.createComparisonAndNotifications(third);
    expect(thirdComparison.comparison?.comparison.hasPriceChange).toBe(true);
    expect(thirdComparison.comparison?.comparison.changedLinesCount).toBe(1);
    const acChange = thirdComparison.comparison?.lineChanges.find((line) => line.tariffCode === "AC-01");
    expect(acChange?.deltaAmountTlPerKwh).toBe(0.3);
    expect(acChange?.deltaPercent || 0).toBeCloseTo(3.452244, 5);
    expect(thirdComparison.notifications).toHaveLength(1);

    const stats = repo.getStats();
    expect(stats.cpoCount).toBe(1);
    expect(stats.pricingSnapshotCount).toBe(2);
    expect(stats.pricingProductCount).toBe(2);
    expect(stats.pricingLineCount).toBe(4);
    expect(stats.policySnapshotCount).toBe(1);
    expect(stats.policyClauseCount).toBe(2);
    expect(stats.reviewEventCount).toBe(3);
    expect(stats.comparisonCount).toBe(3);
    expect(stats.notificationCount).toBe(1);

    const latest = repo.getLatestByCpo("solarsarj");
    expect(latest).toBeTruthy();
    expect(latest?.pricingProducts.length).toBe(2);
    expect(latest?.pricingProducts.map((item) => item.id).sort()).toEqual([
      "solarsarj_ac_01",
      "solarsarj_dc_ccs_01",
    ]);
    expect(latest?.pricingLines.find((line) => line.tariffCode === "AC-01")?.unitPriceTlPerKwh).toBe(8.99);
    expect(latest?.pricingLines.find((line) => line.tariffCode === "AC-01")?.productId).toBe("solarsarj_ac_01");

    const history = repo.getHistoryByCpo("solarsarj", 5);
    expect(history).toHaveLength(3);

    const latestComparison = repo.getLatestComparisonByCpo("solarsarj");
    expect(latestComparison?.comparison.hasPriceChange).toBe(true);
    expect(latestComparison?.lineChanges.some((line) => line.tariffCode === "AC-01")).toBe(true);

    const notifications = repo.listNotifications("solarsarj");
    expect(notifications).toHaveLength(1);
    const ack = repo.acknowledgeNotification(notifications[0].id);
    expect(ack?.acknowledgedAt).toBeTruthy();
    expect(repo.listNotifications("solarsarj")).toHaveLength(0);
  });

  it("enforces one CPO scraper tenant per source config", () => {
    const configs = repo.ensureSourceConfigs(["solarsarj", "zes"]);
    expect(configs.find((item) => item.cpoKey === "solarsarj")?.tenantId).toBe("solarsarj");
    expect(configs.find((item) => item.cpoKey === "zes")?.tenantId).toBe("zes");

    const updated = repo.upsertSourceConfig("solarsarj", {
      tenantId: "custom-tenant-ignored",
      enabled: false,
    });
    expect(updated.tenantId).toBe("solarsarj");

    const solarsarjOnly = repo.listSourceConfigs({ tenantId: "solarsarj", includeDisabled: true });
    expect(solarsarjOnly.map((item) => item.cpoKey)).toEqual(["solarsarj"]);
    expect(repo.listSourceConfigs({ tenantId: "custom-tenant-ignored", includeDisabled: true })).toHaveLength(0);
  });
});
