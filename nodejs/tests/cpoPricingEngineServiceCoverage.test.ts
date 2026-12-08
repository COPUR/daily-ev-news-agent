import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { CpoPricingReviewResult } from "../src/services/cpoPricing/types.js";
import type {
  CpoChangeNotificationCollectionItem,
  CpoInvariantViolation,
  CpoLatestView,
  CpoPricingComparisonResult,
  CpoPricingIngestResult,
  CpoSourceConfigCollectionItem,
  CpoSourceConfigSeedItem,
} from "../src/services/cpoPricingEngine/types.js";

const MOCKED_MODULES = [
  "../src/services/cpoPricing/index.js",
  "../src/services/cpoPricingEngine/sourceCatalog.js",
  "../src/utils/logger.js",
  "../src/services/cpoPricingEngine/repository.js",
] as const;

let envSnapshot: NodeJS.ProcessEnv = {};

beforeAll(() => {
  envSnapshot = { ...process.env };
});

afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
  for (const mod of MOCKED_MODULES) {
    vi.doUnmock(mod);
  }
  vi.resetModules();
});

afterAll(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in envSnapshot)) {
      delete process.env[key];
    }
  }
  for (const [key, value] of Object.entries(envSnapshot)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  for (const mod of MOCKED_MODULES) {
    vi.doUnmock(mod);
  }
  vi.resetModules();
});

function makeSourceConfig(overrides: Partial<CpoSourceConfigCollectionItem> = {}): CpoSourceConfigCollectionItem {
  const cpoKey = overrides.cpoKey ?? "zes";
  return {
    id: `source_${cpoKey}`,
    cpoKey,
    cpoName: overrides.cpoName ?? cpoKey.toUpperCase(),
    legalNameShort: null,
    tenantId: overrides.tenantId ?? cpoKey,
    enabled: true,
    priority: 10,
    scraperKey: cpoKey,
    sourceType: "official",
    targetUrlHint: `https://example.com/${cpoKey}`,
    licenseNumber: null,
    licenseStatus: null,
    registeredBrands: [],
    catalogAuthority: null,
    lastRunAt: null,
    lastRunStatus: null,
    lastRunMessage: null,
    createdAt: "2026-02-01T00:00:00.000Z",
    updatedAt: "2026-02-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeSeed(overrides: Partial<CpoSourceConfigSeedItem> = {}): CpoSourceConfigSeedItem {
  const cpoKey = overrides.cpoKey ?? "zes";
  return {
    cpoKey,
    cpoName: cpoKey.toUpperCase(),
    legalNameShort: null,
    tenantId: cpoKey,
    enabled: true,
    priority: 10,
    scraperKey: cpoKey,
    sourceType: "official",
    targetUrlHint: `https://example.com/${cpoKey}`,
    ...overrides,
  };
}

function makeReview(overrides: Partial<CpoPricingReviewResult> = {}): CpoPricingReviewResult {
  return {
    cpoKey: "zes",
    cpoName: "ZES",
    sourceType: "official",
    pricingUrl: "https://example.com/zes",
    fetchedAt: "2026-02-20T10:00:00.000Z",
    sourceUpdatedAt: null,
    lines: [
      {
        categoryName: "AC Soket",
        tariffCode: "AC-01",
        connectorLabel: "AC-01",
        connectorType: "ac",
        unitPriceTlPerKwh: 8.5,
        powerKwMin: 11,
        powerKwMax: 22,
        currency: "TRY",
        unit: "TL/kWh",
      },
    ],
    policy: { clauses: {} },
    notes: [],
    warnings: [],
    ...overrides,
  };
}

function createRepositoryMock() {
  return {
    getSchemaDescriptor: vi.fn(() => ({
      schemaVersion: 3,
      schemaName: "cpo_pricing_engine/mongodb-v3",
      normalizationModel: "reference-first MongoDB",
      collections: [],
    })),
    getStats: vi.fn(async () => ({
      storagePath: "mongodb:cpo_*",
      sourceConfigCount: 1,
      cpoCount: 1,
      pricingSnapshotCount: 1,
      pricingProductCount: 1,
      pricingLineCount: 1,
      policySnapshotCount: 1,
      policyClauseCount: 0,
      reviewEventCount: 1,
      comparisonCount: 1,
      comparisonLineCount: 0,
      notificationCount: 0,
      updatedAt: "2026-02-20T10:00:00.000Z",
    })),
    syncSourceConfigs: vi.fn(async (seeds: CpoSourceConfigSeedItem[]) =>
      seeds.map((seed) => makeSourceConfig({ ...seed })),
    ),
    listSourceConfigs: vi.fn(async () => [makeSourceConfig()]),
    upsertSourceConfig: vi.fn(async (cpoKey: string, input: Record<string, unknown>) =>
      makeSourceConfig({ cpoKey, ...(input as Partial<CpoSourceConfigCollectionItem>) }),
    ),
    toggleSourceConfig: vi.fn(async (cpoKey: string, enabled: boolean) =>
      makeSourceConfig({ cpoKey, enabled }),
    ),
    applyPipelineSourceOutcomes: vi.fn(async () => undefined),
    getLatestByCpo: vi.fn(async (): Promise<CpoLatestView | null> => null),
    getLatestComparisonByCpo: vi.fn(async (): Promise<CpoPricingComparisonResult | null> => null),
    listNotifications: vi.fn(async (): Promise<CpoChangeNotificationCollectionItem[]> => []),
    acknowledgeNotification: vi.fn(async (): Promise<CpoChangeNotificationCollectionItem | null> => null),
    listCpos: vi.fn(async () => []),
    getHistoryByCpo: vi.fn(async () => []),
    ingestReview: vi.fn(async (review: CpoPricingReviewResult, invariantViolations: CpoInvariantViolation[]): Promise<CpoPricingIngestResult> => ({
      cpoKey: review.cpoKey.toLowerCase(),
      reviewEventId: `review_${review.cpoKey}`,
      previousPricingSnapshotId: null,
      previousPolicySnapshotId: null,
      pricingSnapshotId: `pricing_${review.cpoKey}`,
      policySnapshotId: `policy_${review.cpoKey}`,
      pricingChanged: true,
      policyChanged: true,
      invariantViolations,
    })),
    createComparisonAndNotifications: vi.fn(async () => ({
      comparison: null as CpoPricingComparisonResult | null,
      notifications: [] as CpoChangeNotificationCollectionItem[],
    })),
  };
}

async function loadServiceHarness(options: {
  supportedKeys?: string[];
  canonicalKeys?: string[];
  seeds?: CpoSourceConfigSeedItem[];
  reviewImpl?: (key: string) => Promise<CpoPricingReviewResult>;
  mockDefaultRepo?: boolean;
} = {}) {
  vi.resetModules();

  const listCanonicalCpoReviewers = vi.fn(() => options.canonicalKeys ?? ["zes", "esarj"]);
  const listSupportedCpoReviewers = vi.fn(() => options.supportedKeys ?? ["zes", "esarj"]);
  const reviewCpoPricing = vi.fn(options.reviewImpl ?? (async (key: string) => makeReview({ cpoKey: key, cpoName: key.toUpperCase() })));
  const buildCpoSourceConfigSeeds = vi.fn(() => options.seeds ?? [makeSeed({ cpoKey: "zes", enabled: true }), makeSeed({ cpoKey: "esarj", enabled: false })]);
  const logger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };

  const defaultRepoMock = createRepositoryMock();

  vi.doMock("../src/services/cpoPricing/index.js", () => ({
    listCanonicalCpoReviewers,
    listSupportedCpoReviewers,
    reviewCpoPricing,
  }));
  vi.doMock("../src/services/cpoPricingEngine/sourceCatalog.js", () => ({
    buildCpoSourceConfigSeeds,
  }));
  vi.doMock("../src/utils/logger.js", () => ({
    logger,
  }));
  if (options.mockDefaultRepo !== false) {
    vi.doMock("../src/services/cpoPricingEngine/repository.js", () => ({
      CpoPricingMongoRepository: class {
        constructor() {
          return defaultRepoMock;
        }
      },
    }));
  }

  const mod = await import("../src/services/cpoPricingEngine/service.js");
  return {
    CpoPricingEngineService: mod.CpoPricingEngineService,
    cpoPricingEngineService: mod.cpoPricingEngineService,
    defaultRepoMock,
    listCanonicalCpoReviewers,
    listSupportedCpoReviewers,
    reviewCpoPricing,
    buildCpoSourceConfigSeeds,
    logger,
  };
}

describe("CpoPricingEngineService coverage", () => {
  it("uses default repository and default source seed provider on the singleton", async () => {
    const {
      cpoPricingEngineService,
      defaultRepoMock,
      listCanonicalCpoReviewers,
      listSupportedCpoReviewers,
      buildCpoSourceConfigSeeds,
      logger,
    } = await loadServiceHarness();

    expect(cpoPricingEngineService.supportedCpos()).toEqual(["zes", "esarj"]);
    expect(listSupportedCpoReviewers).toHaveBeenCalledTimes(1);

    const schema = cpoPricingEngineService.getSchemaDescriptor();
    expect(schema.schemaName).toBe("cpo_pricing_engine/mongodb-v3");
    await expect(cpoPricingEngineService.getStoreStats()).resolves.toMatchObject({ cpoCount: 1 });

    await cpoPricingEngineService.listSourceConfigs({ includeDisabled: true });
    expect(listCanonicalCpoReviewers).toHaveBeenCalledTimes(1);
    expect(buildCpoSourceConfigSeeds).toHaveBeenCalledWith({
      supportedReviewerKeys: ["zes", "esarj"],
    });
    expect(defaultRepoMock.syncSourceConfigs).toHaveBeenCalledTimes(1);
    expect(logger.info).toHaveBeenCalledWith(
      { sourceConfigCount: 2, enabledSourceConfigCount: 1 },
      "cpo_source_configs_synced",
    );
  });

  it("logs source config sync only when count:enabled signature changes", async () => {
    const { CpoPricingEngineService, logger } = await loadServiceHarness();
    const repo = createRepositoryMock();
    let toggle = false;
    repo.syncSourceConfigs.mockImplementation(async () => [
      makeSourceConfig({ cpoKey: "zes", enabled: true }),
      makeSourceConfig({ cpoKey: "esarj", enabled: toggle }),
    ]);

    const service = new CpoPricingEngineService(repo as any, () => [makeSeed({ cpoKey: "zes" })]);

    await service.listSourceConfigs();
    await service.upsertSourceConfig("zes", { priority: 5 });
    expect(logger.info).toHaveBeenCalledTimes(1);

    toggle = true;
    await service.toggleSourceConfig("esarj", true);
    expect(logger.info).toHaveBeenCalledTimes(2);
    expect(logger.info).toHaveBeenLastCalledWith(
      { sourceConfigCount: 2, enabledSourceConfigCount: 2 },
      "cpo_source_configs_synced",
    );
  });

  it("delegates pass-through repository queries and mutations", async () => {
    const { CpoPricingEngineService } = await loadServiceHarness();
    const repo = createRepositoryMock();
    const service = new CpoPricingEngineService(repo as any, () => []);

    await service.applyPipelineSourceOutcomes([
      {
        tenantId: "zes",
        cpoKey: "zes",
        status: "success",
        persisted: true,
        notifications: 0,
        changedLines: 0,
        netDeltaTlPerKwh: 0,
        maxAbsoluteDeltaPercent: null,
        error: null,
      },
    ]);
    await service.listCpos();
    await service.getLatestByCpo("zes");
    await service.getHistoryByCpo("zes");
    await service.getHistoryByCpo("zes", 5);
    await service.getLatestComparisonByCpo("zes");
    await service.listNotifications();
    await service.listNotifications("zes", true);
    await service.acknowledgeNotification("notif-1");

    expect(repo.applyPipelineSourceOutcomes).toHaveBeenCalledTimes(1);
    expect(repo.listCpos).toHaveBeenCalledTimes(1);
    expect(repo.getLatestByCpo).toHaveBeenCalledWith("zes");
    expect(repo.getHistoryByCpo).toHaveBeenNthCalledWith(1, "zes", 20);
    expect(repo.getHistoryByCpo).toHaveBeenNthCalledWith(2, "zes", 5);
    expect(repo.getLatestComparisonByCpo).toHaveBeenCalledWith("zes");
    expect(repo.listNotifications).toHaveBeenNthCalledWith(1, undefined, false);
    expect(repo.listNotifications).toHaveBeenNthCalledWith(2, "zes", true);
    expect(repo.acknowledgeNotification).toHaveBeenCalledWith("notif-1");
  });

  it("builds filtered and sorted pipeline plans", async () => {
    const { CpoPricingEngineService } = await loadServiceHarness();
    const repo = createRepositoryMock();
    repo.listSourceConfigs.mockResolvedValue([
      makeSourceConfig({ cpoKey: "zes", tenantId: "tenant-z", enabled: true }),
      makeSourceConfig({ cpoKey: "esarj", tenantId: "  ", enabled: false }),
      makeSourceConfig({ cpoKey: "trugo", tenantId: "tenant-a", enabled: true }),
    ]);

    const service = new CpoPricingEngineService(repo as any, () => []);

    const defaultPlan = await service.buildPipelinePlan();
    expect(repo.listSourceConfigs).toHaveBeenLastCalledWith({ includeDisabled: false });
    expect(defaultPlan.totalEnabledSources).toBe(3);
    expect(defaultPlan.tenants).toEqual([
      { tenantId: "esarj", cpoKeys: ["esarj"] },
      { tenantId: "tenant-a", cpoKeys: ["trugo"] },
      { tenantId: "tenant-z", cpoKeys: ["zes"] },
    ]);

    const filteredPlan = await service.buildPipelinePlan({
      tenantIds: [" tenant-a ", "tenant-z"],
      cpoKeys: [" ZES ", "esarj"],
      includeDisabled: true,
    });
    expect(repo.listSourceConfigs).toHaveBeenLastCalledWith({ includeDisabled: true });
    expect(filteredPlan.totalEnabledSources).toBe(1);
    expect(filteredPlan.tenants).toEqual([{ tenantId: "tenant-z", cpoKeys: ["zes"] }]);
  });

  it("builds latest results with placeholder rows, product fallbacks, power bands, policy summaries, and sorting", async () => {
    const { CpoPricingEngineService } = await loadServiceHarness();
    const repo = createRepositoryMock();

    const configs = [
      makeSourceConfig({ cpoKey: "beta", cpoName: "Beta CPO", tenantId: "t-beta", targetUrlHint: "https://beta.example" }),
      makeSourceConfig({ cpoKey: "alpha", cpoName: "Alpha CPO", tenantId: "t-alpha", targetUrlHint: "https://alpha.example" }),
      makeSourceConfig({ cpoKey: "gamma", cpoName: "Gamma CPO", tenantId: "t-gamma", targetUrlHint: null }),
    ];
    repo.listSourceConfigs.mockResolvedValue(configs);

    repo.getLatestByCpo.mockImplementation(async (cpoKey: string) => {
      if (cpoKey === "beta") return null;
      if (cpoKey === "gamma") {
        return {
          cpo: {
            cpoKey: "gamma",
            cpoName: "Gamma CPO",
            sourceType: "official",
            pricingUrl: "https://gamma.example/prices",
            status: "active",
            firstSeenAt: "2026-02-01T00:00:00.000Z",
            lastSeenAt: "2026-02-20T00:00:00.000Z",
            latestPricingSnapshotId: "ps-g",
            latestPolicySnapshotId: "pol-g",
            latestReviewEventId: "rev-g",
            createdAt: "2026-02-01T00:00:00.000Z",
            updatedAt: "2026-02-20T00:00:00.000Z",
          },
          reviewEvent: {
            id: "rev-g",
            cpoKey: "gamma",
            sourceType: "official",
            pricingUrl: "https://gamma.example/prices",
            fetchedAt: "2026-02-20T12:00:00.000Z",
            sourceUpdatedAt: null,
            pricingSnapshotId: "ps-g",
            policySnapshotId: "pol-g",
            notes: ["x".repeat(110)],
            warnings: [],
            invariantViolations: [],
            createdAt: "2026-02-20T12:00:00.000Z",
          },
          pricingSnapshot: {
            id: "ps-g",
            cpoKey: "gamma",
            sourceType: "official",
            pricingUrl: "https://gamma.example/prices",
            fingerprint: "fp-g",
            lineCount: 2,
            fetchedAt: "2026-02-20T12:00:00.000Z",
            sourceUpdatedAt: null,
            createdAt: "2026-02-20T12:00:00.000Z",
          },
          pricingProducts: [],
          pricingLines: [
            {
              id: "l-g-1",
              cpoKey: "gamma",
              pricingSnapshotId: "ps-g",
              productId: "missing-prod",
              categoryName: "",
              tariffCode: "",
              connectorLabel: "",
              connectorType: "dc",
              unitPriceTlPerKwh: 14.1234567,
              powerKwMin: 60,
              powerKwMax: 60,
              currency: "TRY",
              unit: "" as any,
            },
            {
              id: "l-g-2",
              cpoKey: "gamma",
              pricingSnapshotId: "ps-g",
              productId: "missing-prod-2",
              categoryName: "Cat",
              tariffCode: "T-2",
              connectorLabel: "Şarj Ünitesi ğçöüı",
              connectorType: "dc",
              unitPriceTlPerKwh: Number.NaN,
              powerKwMin: null,
              powerKwMax: 50,
              currency: "TRY",
              unit: "TL/kWh",
            },
          ],
          policySnapshot: {
            id: "pol-g",
            cpoKey: "gamma",
            sourceType: "official",
            pricingUrl: "https://gamma.example/prices",
            fingerprint: "pfp-g",
            clauseCount: 0,
            fetchedAt: "2026-02-20T12:00:00.000Z",
            createdAt: "2026-02-20T12:00:00.000Z",
          },
          policyClauses: [],
        };
      }

      return {
        cpo: {
          cpoKey: "alpha",
          cpoName: "Alpha CPO",
          sourceType: "official",
          pricingUrl: "https://alpha.example/prices",
          status: "active",
          firstSeenAt: "2026-02-01T00:00:00.000Z",
          lastSeenAt: "2026-02-20T00:00:00.000Z",
          latestPricingSnapshotId: "ps-a",
          latestPolicySnapshotId: "pol-a",
          latestReviewEventId: "rev-a",
          createdAt: "2026-02-01T00:00:00.000Z",
          updatedAt: "2026-02-20T00:00:00.000Z",
        },
        reviewEvent: {
          id: "rev-a",
          cpoKey: "alpha",
          sourceType: "official",
          pricingUrl: "https://alpha.example/prices",
          fetchedAt: "2026-02-20T11:00:00.000Z",
          sourceUpdatedAt: null,
          pricingSnapshotId: "ps-a",
          policySnapshotId: "pol-a",
          notes: ["KDV dahildir"],
          warnings: ["Minor warning"],
          invariantViolations: [],
          createdAt: "2026-02-20T11:00:00.000Z",
        },
        pricingSnapshot: {
          id: "ps-a",
          cpoKey: "alpha",
          sourceType: "official",
          pricingUrl: "https://alpha.example/prices",
          fingerprint: "fp-a",
          lineCount: 3,
          fetchedAt: "2026-02-20T11:00:00.000Z",
          sourceUpdatedAt: null,
          createdAt: "2026-02-20T11:00:00.000Z",
        },
        pricingProducts: [
          {
            id: "prod-ac",
            cpoKey: "alpha",
            productName: "AC Standard",
            productCategory: "AC",
            productDescription: "Wallbox AC",
            connectorType: "ac",
            createdAt: "2026-02-01T00:00:00.000Z",
            updatedAt: "2026-02-01T00:00:00.000Z",
          },
        ],
        pricingLines: [
          {
            id: "l-a-1",
            cpoKey: "alpha",
            pricingSnapshotId: "ps-a",
            productId: "prod-dc-min",
            categoryName: "DC Fast",
            tariffCode: "DC-100",
            connectorLabel: "DC-100",
            connectorType: "dc",
            unitPriceTlPerKwh: 12.5,
            powerKwMin: 100,
            powerKwMax: null,
            currency: "TRY",
            unit: "TL/kWh",
          },
          {
            id: "l-a-2",
            cpoKey: "alpha",
            pricingSnapshotId: "ps-a",
            productId: "prod-ac",
            categoryName: "AC Socket",
            tariffCode: "AC-22",
            connectorLabel: "AC-22",
            connectorType: "ac",
            unitPriceTlPerKwh: 8.25,
            powerKwMin: 11,
            powerKwMax: 22,
            currency: "TRY",
            unit: "TL/kWh",
          },
          {
            id: "l-a-3",
            cpoKey: "alpha",
            pricingSnapshotId: "ps-a",
            productId: "prod-ac-band",
            categoryName: "AC Range",
            tariffCode: "AC-2",
            connectorLabel: "AC-2",
            connectorType: "ac",
            unitPriceTlPerKwh: 7.5,
            powerKwMin: 7,
            powerKwMax: 22,
            currency: "TRY",
            unit: "TL/kWh",
          },
        ],
        policySnapshot: {
          id: "pol-a",
          cpoKey: "alpha",
          sourceType: "official",
          pricingUrl: "https://alpha.example/prices",
          fingerprint: "pfp-a",
          clauseCount: 3,
          fetchedAt: "2026-02-20T11:00:00.000Z",
          createdAt: "2026-02-20T11:00:00.000Z",
        },
        policyClauses: [
          {
            id: "c1",
            cpoKey: "alpha",
            policySnapshotId: "pol-a",
            clauseKey: "guest_pricing",
            key: "guest_pricing",
            title: "Misafir",
            text: "Misafir depozito 500 TL",
          },
          {
            id: "c2",
            cpoKey: "alpha",
            policySnapshotId: "pol-a",
            clauseKey: "idle_parking",
            key: "idle_parking",
            title: "Idle",
            text: "Dakika basina isgaliye ucreti",
          },
          {
            id: "c3",
            cpoKey: "alpha",
            policySnapshotId: "pol-a",
            clauseKey: "reservation_no_show",
            key: "reservation_no_show",
            title: "Rezervasyon",
            text: "Rezervasyon no-show bedeli",
          },
        ],
      };
    });

    repo.getLatestComparisonByCpo.mockImplementation(async (cpoKey: string) => {
      if (cpoKey !== "alpha") return null;
      return {
        comparison: {
          id: "cmp-a",
          cpoKey: "alpha",
          reviewEventId: "rev-a",
          fromPricingSnapshotId: "ps-0",
          toPricingSnapshotId: "ps-a",
          fromPolicySnapshotId: "pol-0",
          toPolicySnapshotId: "pol-a",
          hasPriceChange: true,
          hasPolicyChange: false,
          totalLinesCompared: 3,
          changedLinesCount: 1,
          increasedLinesCount: 1,
          decreasedLinesCount: 0,
          addedLinesCount: 0,
          removedLinesCount: 0,
          unchangedLinesCount: 2,
          netDeltaTlPerKwh: 1.5,
          maxAbsoluteDeltaTlPerKwh: 1.5,
          maxAbsoluteDeltaPercent: 15,
          createdAt: "2026-02-20T11:05:00.000Z",
        },
        lineChanges: [],
      };
    });

    repo.listNotifications.mockImplementation(async (cpoKey?: string) =>
      cpoKey === "alpha"
        ? [
            {
              id: "n-1",
              cpoKey: "alpha",
              reviewEventId: "rev-a",
              comparisonId: "cmp-a",
              level: "info",
              title: "Price changed",
              message: "msg",
              acknowledgedAt: null,
              createdAt: "2026-02-20T11:05:00.000Z",
            },
          ]
        : [],
    );

    const service = new CpoPricingEngineService(repo as any, () => []);
    const rows = await service.buildLatestResults({ includeDisabled: false });

    expect(repo.listSourceConfigs).toHaveBeenCalledWith({
      tenantId: undefined,
      cpoKeys: undefined,
      includeDisabled: false,
    });
    expect(rows.map((r) => [r.cpoKey, r.productName, r.priceTlPerKwh])).toEqual([
      ["alpha", "AC-2", 7.5],
      ["alpha", "AC Standard", 8.25],
      ["alpha", "DC-100", 12.5],
      ["beta", "To be found", null],
      ["gamma", "DC", 14.123457],
      ["gamma", "Şarj Ünitesi ğçöüı", null],
    ]);

    const alphaAc2 = rows[0];
    expect(alphaAc2.productDescription).toBe("Güç: 7-22kW");
    expect(alphaAc2.notesSummary).toBe(
      "Misafir depozito + Idle ücreti + Rezervasyon + KDV bilgisi + Uyarı var",
    );
    expect(alphaAc2.changedLinesCount).toBe(1);
    expect(alphaAc2.maxAbsoluteDeltaPercent).toBe(15);
    expect(alphaAc2.notificationOpenCount).toBe(1);

    const alphaAcProd = rows[1];
    expect(alphaAcProd.productId).toBe("prod-ac");
    expect(alphaAcProd.productDescription).toBe("Wallbox AC");

    const alphaDc = rows[2];
    expect(alphaDc.productDescription).toBe("Güç: >=100kW");

    const betaPlaceholder = rows[3];
    expect(betaPlaceholder).toMatchObject({
      productId: "beta_to_be_found",
      productCategory: "-",
      connectorType: "other",
      unit: null,
      notesSummary: "-",
      pricingUrl: "https://beta.example",
    });

    const gammaDc1 = rows[4];
    expect(gammaDc1.productDescription).toBe("Güç: 60kW");
    expect(gammaDc1.unit).toBe("TL/kWh");
    expect(gammaDc1.notesSummary.endsWith("...")).toBe(true);
    expect(gammaDc1.notesSummary.length).toBeLessThanOrEqual(96);

    const gammaDc2 = rows[5];
    expect(gammaDc2.productId).toBe("gamma_sarj_unitesi_gcoui");
    expect(gammaDc2.productDescription).toBe("Güç: <=50kW");
  });

  it("summarizes first non-empty policy clause when no keyword tags or warnings match", async () => {
    const { CpoPricingEngineService } = await loadServiceHarness();
    const repo = createRepositoryMock();
    repo.listSourceConfigs.mockResolvedValue([makeSourceConfig({ cpoKey: "delta", cpoName: "Delta" })]);
    repo.getLatestByCpo.mockResolvedValue({
      cpo: {
        cpoKey: "delta",
        cpoName: "Delta",
        sourceType: "official",
        pricingUrl: "https://delta.example",
        status: "active",
        firstSeenAt: "2026-02-01T00:00:00.000Z",
        lastSeenAt: "2026-02-20T00:00:00.000Z",
        latestPricingSnapshotId: "ps-d",
        latestPolicySnapshotId: "pol-d",
        latestReviewEventId: "rev-d",
        createdAt: "2026-02-01T00:00:00.000Z",
        updatedAt: "2026-02-20T00:00:00.000Z",
      },
      reviewEvent: {
        id: "rev-d",
        cpoKey: "delta",
        sourceType: "official",
        pricingUrl: "https://delta.example",
        fetchedAt: "2026-02-20T00:00:00.000Z",
        sourceUpdatedAt: null,
        pricingSnapshotId: "ps-d",
        policySnapshotId: "pol-d",
        notes: ["fallback note"],
        warnings: [],
        invariantViolations: [],
        createdAt: "2026-02-20T00:00:00.000Z",
      },
      pricingSnapshot: {
        id: "ps-d",
        cpoKey: "delta",
        sourceType: "official",
        pricingUrl: "https://delta.example",
        fingerprint: "fp-d",
        lineCount: 0,
        fetchedAt: "2026-02-20T00:00:00.000Z",
        sourceUpdatedAt: null,
        createdAt: "2026-02-20T00:00:00.000Z",
      },
      pricingProducts: [],
      pricingLines: [],
      policySnapshot: {
        id: "pol-d",
        cpoKey: "delta",
        sourceType: "official",
        pricingUrl: "https://delta.example",
        fingerprint: "pfp-d",
        clauseCount: 2,
        fetchedAt: "2026-02-20T00:00:00.000Z",
        createdAt: "2026-02-20T00:00:00.000Z",
      },
      policyClauses: [
        { id: "c0", cpoKey: "delta", policySnapshotId: "pol-d", clauseKey: "other", key: "other", title: "Empty", text: "   " },
        { id: "c1", cpoKey: "delta", policySnapshotId: "pol-d", clauseKey: "commercial_note", key: "commercial_note", title: "Info", text: "Tarifeler aylik guncellenir." },
      ],
    });

    const service = new CpoPricingEngineService(repo as any, () => []);
    const rows = await service.buildLatestResults();
    expect(rows).toHaveLength(1);
    expect(rows[0].notesSummary).toBe("Tarifeler aylik guncellenir.");
  });

  it("handles reviewSingle validation, strictInvariants, persist:false, and partial status", async () => {
    const { CpoPricingEngineService } = await loadServiceHarness({
      reviewImpl: async (key: string) => {
        if (key === "bad") {
          return makeReview({
            cpoKey: "bad",
            cpoName: "",
            lines: [],
          });
        }
        return makeReview({ cpoKey: key });
      },
    });

    const repo = createRepositoryMock();
    const service = new CpoPricingEngineService(repo as any, () => []);

    await expect(service.reviewSingle("   ")).rejects.toThrow("cpoKey is required.");

    const noPersist = await service.reviewSingle("  ZES ", { persist: false });
    expect(noPersist.cpoKey).toBe("zes");
    expect(noPersist.status).toBe("success");
    expect(noPersist.ingestResult).toBeNull();
    expect(noPersist.comparison).toBeNull();
    expect(noPersist.notifications).toEqual([]);
    expect(repo.ingestReview).not.toHaveBeenCalled();

    const persistedOk = await service.reviewSingle("zes");
    expect(persistedOk.status).toBe("success");
    expect(repo.ingestReview).toHaveBeenCalledTimes(1);
    expect(repo.createComparisonAndNotifications).toHaveBeenCalledTimes(1);

    const partialResult = await service.reviewSingle("bad");
    expect(partialResult.status).toBe("partial");
    expect(partialResult.invariantViolations.some((v) => v.severity === "error")).toBe(true);
    expect(repo.ingestReview).toHaveBeenCalledTimes(2);

    await expect(service.reviewSingle("bad", { strictInvariants: true })).rejects.toThrow(
      "Invariant check failed for bad: 1 error(s).",
    );
    expect(repo.ingestReview).toHaveBeenCalledTimes(2);
  });

  it("runs reviewBatch with deduplicated keys, default supported keys, and mixed Error/string failures", async () => {
    const { CpoPricingEngineService } = await loadServiceHarness({
      supportedKeys: ["alpha", "beta"],
      reviewImpl: async (key: string) => {
        if (key === "err-obj") throw new Error("scraper timeout");
        if (key === "err-str") throw "non-error failure";
        if (key === "partial-one") return makeReview({ cpoKey: key, pricingUrl: "" });
        return makeReview({ cpoKey: key });
      },
    });
    const repo = createRepositoryMock();
    const service = new CpoPricingEngineService(repo as any, () => []);

    const batch = await service.reviewBatch(["  OK ", "ok", "PARTIAL-ONE", "ERR-OBJ", "ERR-STR", ""]);
    expect(batch.cpoKeys).toEqual(["err-obj", "err-str", "ok", "partial-one"]);
    expect(batch.total).toBe(4);
    expect(batch.success).toBe(1);
    expect(batch.partial).toBe(1);
    expect(batch.failed).toBe(2);
    expect(batch.items.find((i) => i.cpoKey === "err-obj")?.error).toBe("scraper timeout");
    expect(batch.items.find((i) => i.cpoKey === "err-str")?.error).toBe("non-error failure");
    expect(batch.items.find((i) => i.cpoKey === "ok")?.error).toBeNull();

    const defaultBatch = await service.reviewBatch(undefined, { persist: false });
    expect(defaultBatch.cpoKeys).toEqual(["alpha", "beta"]);
    expect(defaultBatch.total).toBe(2);
    expect(defaultBatch.success).toBe(2);
  });
});
