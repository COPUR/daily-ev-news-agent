import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { CpoPolicy, CpoPricingReviewResult } from "../src/services/cpoPricing/types.js";
import {
  flattenPolicyClauses,
  validateCpoPricingReviewInvariants,
} from "../src/services/cpoPricingEngine/invariants.js";
import type { CpoPricingIngestResult } from "../src/services/cpoPricingEngine/types.js";

const MOCKED_MODULES = [
  "../src/infrastructure/mongodb/models.js",
  "../src/infrastructure/mongodb/connection.js",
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

function makeReview(overrides: Partial<CpoPricingReviewResult> = {}): CpoPricingReviewResult {
  return {
    cpoKey: "zes",
    cpoName: "ZES",
    sourceType: "official",
    pricingUrl: "https://example.com/zes",
    fetchedAt: "2026-02-20T10:00:00.000Z",
    sourceUpdatedAt: "2026-02-19T00:00:00.000Z",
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
    policy: {
      clauses: {
        prereq: {
          key: "prereq",
          title: "Prerequisite",
          text: "On kosul bilgisi",
          attributes: { deposit: 100 },
        },
      },
    },
    notes: ["  note one ", ""],
    warnings: ["  ", "warn one"],
    ...overrides,
  };
}

function makeModelStub() {
  const findOneLean = vi.fn(async () => null);
  const findLean = vi.fn(async () => []);
  const findOneAndUpdateLean = vi.fn(async () => null);

  return {
    estimatedDocumentCount: vi.fn(async () => 0),
    findOne: vi.fn(() => ({
      lean: findOneLean,
      sort: vi.fn(() => ({ lean: findOneLean })),
      session: vi.fn(() => ({ lean: findOneLean })),
    })),
    find: vi.fn(() => ({
      lean: findLean,
      sort: vi.fn(() => ({ lean: findLean })),
    })),
    findOneAndUpdate: vi.fn(() => ({ lean: findOneAndUpdateLean })),
    aggregate: vi.fn(async () => []),
    bulkWrite: vi.fn(async () => ({ ok: 1 })),
    updateOne: vi.fn(async () => ({ upsertedCount: 1, matchedCount: 1, modifiedCount: 1 })),
    updateMany: vi.fn(async () => ({ matchedCount: 0, modifiedCount: 0 })),
    insertMany: vi.fn(async () => []),
    create: vi.fn(async () => []),
    _lean: {
      findOneLean,
      findLean,
      findOneAndUpdateLean,
    },
  };
}

async function loadRepositoryHarness() {
  vi.resetModules();

  const models = {
    CpoComparisonLineModel: makeModelStub(),
    CpoNotificationModel: makeModelStub(),
    CpoPolicyClauseModel: makeModelStub(),
    CpoPolicySnapshotModel: makeModelStub(),
    CpoPriceComparisonModel: makeModelStub(),
    CpoPricingLineModel: makeModelStub(),
    CpoPricingProductModel: makeModelStub(),
    CpoPricingSnapshotModel: makeModelStub(),
    CpoRegistryModel: makeModelStub(),
    CpoReviewEventModel: makeModelStub(),
    CpoSourceConfigModel: makeModelStub(),
  };

  const session = { id: "cpo-tx-session" };
  const withMongoTransaction = vi.fn(async (work: (s: unknown) => Promise<unknown>) => work(session));

  vi.doMock("../src/infrastructure/mongodb/models.js", () => models);
  vi.doMock("../src/infrastructure/mongodb/connection.js", () => ({ withMongoTransaction }));

  const { CpoPricingMongoRepository } = await import("../src/services/cpoPricingEngine/repository.js");
  return {
    repository: new CpoPricingMongoRepository(),
    models,
    session,
    withMongoTransaction,
  };
}

describe("cpoPricingEngine invariants coverage", () => {
  it("flattens policy clauses in canonical order and falls back to 'other' for missing keys", () => {
    expect(flattenPolicyClauses({} as CpoPolicy)).toEqual([]);

    const flattened = flattenPolicyClauses({
      clauses: {
        commercial_note: { key: "commercial_note", title: "Commercial", text: "Note" },
        prereq: { key: "prereq", title: "Prereq", text: "First" },
        idle_parking: { key: "idle_parking", title: "Idle", text: "Fourth" },
        penalty: { key: "penalty", title: "Penalty", text: "Second" },
        guest_pricing: { key: "guest_pricing", title: "Guest", text: "Third" },
        reservation_no_show: { key: "reservation_no_show", title: "NoShow", text: "Fifth" },
        other: [
          undefined as any,
          { key: "" as any, title: "Fallback", text: "Fallback text" },
          { key: "other", title: "Extra", text: "Extra text" },
        ],
      },
    });

    expect(flattened.map((entry) => entry.clauseKey)).toEqual([
      "prereq",
      "penalty",
      "guest_pricing",
      "idle_parking",
      "reservation_no_show",
      "commercial_note",
      "other",
      "other",
    ]);
  });

  it("returns no violations for a valid review", () => {
    const violations = validateCpoPricingReviewInvariants(makeReview());
    expect(violations).toEqual([]);
  });

  it("reports top-level, empty-lines, line-level, and policy-clause violations", () => {
    const violations = validateCpoPricingReviewInvariants({
      cpoKey: "  ",
      cpoName: "",
      sourceType: "official",
      pricingUrl: " ",
      fetchedAt: "2026-02-20T00:00:00.000Z",
      sourceUpdatedAt: null,
      lines: [],
      policy: {
        clauses: {
          prereq: { key: "prereq", title: "Dup Title", text: "  " },
          other: [
            { key: "prereq", title: "Dup   Title", text: "Non-empty text" },
          ],
        },
      },
      notes: [],
      warnings: [],
    });

    expect(violations.map((v) => v.code)).toEqual([
      "cpo_key_missing",
      "cpo_name_missing",
      "pricing_url_missing",
      "no_tariff_lines",
      "policy_clause_text_missing",
      "policy_clause_duplicate",
    ]);

    const lineViolations = validateCpoPricingReviewInvariants(
      makeReview({
        lines: [
          {
            categoryName: " ",
            tariffCode: "",
            connectorLabel: " ",
            connectorType: "chademo" as any,
            unitPriceTlPerKwh: 0,
            powerKwMin: 120,
            powerKwMax: 50,
            currency: "USD" as any,
            unit: "EUR/kWh" as any,
          },
          {
            categoryName: "Valid Cat",
            tariffCode: "DC-1",
            connectorLabel: "DC-1",
            connectorType: "dc",
            unitPriceTlPerKwh: Number.POSITIVE_INFINITY,
            powerKwMin: 50,
            powerKwMax: 100,
            currency: "TRY",
            unit: "TL/kWh",
          },
        ],
      }),
    );

    expect(lineViolations.map((v) => `${v.path}:${v.code}`)).toEqual([
      "lines[0].categoryName:line_category_missing",
      "lines[0].tariffCode:line_tariff_code_missing",
      "lines[0].connectorLabel:line_connector_label_missing",
      "lines[0].connectorType:line_connector_type_invalid",
      "lines[0].unitPriceTlPerKwh:line_price_invalid",
      "lines[0].currency:line_currency_invalid",
      "lines[0].unit:line_unit_invalid",
      "lines[0].powerKwMin:line_power_band_invalid",
      "lines[1].unitPriceTlPerKwh:line_price_invalid",
    ]);
  });
});

describe("CpoPricingMongoRepository coverage", () => {
  it("reports storage authority and schema descriptor", async () => {
    const { repository } = await loadRepositoryHarness();

    expect(repository.getStorageAuthority()).toBe("mongodb:cpo_*");
    const schema = repository.getSchemaDescriptor();
    expect(schema.schemaVersion).toBe(3);
    expect(schema.schemaName).toBe("cpo_pricing_engine/mongodb-v3");
    expect(schema.collections).toHaveLength(11);
    expect(schema.collections.find((c) => c.name === "cpoRegistry")?.primaryKey).toBe("cpoKey");
    expect(schema.collections.find((c) => c.name === "pricingLines")?.primaryKey).toBe("id");
  });

  it("computes stats from all 11 models with fallback and latest updatedAt", async () => {
    const { repository, models } = await loadRepositoryHarness();

    const fallbackStats = await repository.getStats();
    expect(fallbackStats.storagePath).toBe("mongodb:cpo_*");
    expect(fallbackStats.sourceConfigCount).toBe(0);
    expect(Number.isNaN(Date.parse(fallbackStats.updatedAt))).toBe(false);

    models.CpoSourceConfigModel.estimatedDocumentCount.mockResolvedValue(4);
    models.CpoRegistryModel.estimatedDocumentCount.mockResolvedValue(3);
    models.CpoPricingSnapshotModel._lean.findOneLean.mockResolvedValue({ createdAt: "2026-02-20T09:00:00.000Z" } as any);
    models.CpoNotificationModel._lean.findOneLean.mockResolvedValue({ updatedAt: "2026-02-21T15:30:00.000Z" } as any);

    const stats = await repository.getStats();
    expect(stats.sourceConfigCount).toBe(4);
    expect(stats.cpoCount).toBe(3);
    expect(stats.updatedAt).toBe("2026-02-21T15:30:00.000Z");
  });

  it("lists CPOs via aggregation pipeline", async () => {
    const { repository, models } = await loadRepositoryHarness();
    const expected = [{ cpo: { cpoKey: "zes" }, pricingSnapshotCount: 2, policySnapshotCount: 1, reviewEventCount: 2 }];
    models.CpoRegistryModel.aggregate.mockResolvedValue(expected as any);

    const rows = await repository.listCpos();
    expect(rows).toEqual(expected);
    expect(models.CpoRegistryModel.aggregate).toHaveBeenCalledTimes(1);
  });

  it("syncs source configs, preserves existing license keys, disables stale EPDK licenses, and strips mongo metadata", async () => {
    const { repository, models } = await loadRepositoryHarness();

    models.CpoSourceConfigModel._lean.findLean
      .mockResolvedValueOnce([{ cpoKey: "legacy_zes", licenseNumber: "LIC-1" }] as any)
      .mockResolvedValueOnce([
        {
          _id: "mongo-1",
          __v: 0,
          id: "source_legacy_zes",
          cpoKey: "legacy_zes",
          cpoName: "ZES",
          enabled: true,
        },
      ] as any);

    const synced = await repository.syncSourceConfigs([
      {
        cpoKey: "ZES",
        cpoName: "ZES",
        legalNameShort: "ZES AS",
        tenantId: "zes",
        enabled: true,
        priority: -5,
        scraperKey: "",
        sourceType: "aggregator",
        targetUrlHint: "https://zes.example",
        licenseNumber: "LIC-1",
        licenseStatus: "active",
        registeredBrands: ["ZES", "ZES", ""],
        catalogAuthority: "epdk",
      },
      {
        cpoKey: "   ",
        cpoName: "Ignored",
        legalNameShort: null,
        tenantId: "",
        enabled: false,
        priority: 20,
        scraperKey: "",
        sourceType: "official",
        targetUrlHint: null,
      },
    ]);

    expect(models.CpoSourceConfigModel.bulkWrite).toHaveBeenCalledTimes(1);
    const bulkOps = models.CpoSourceConfigModel.bulkWrite.mock.calls[0][0] as any[];
    expect(bulkOps).toHaveLength(1);
    expect(bulkOps[0].updateOne.filter).toEqual({ cpoKey: "legacy_zes" });
    expect(bulkOps[0].updateOne.update.$set).toMatchObject({
      priority: 0,
      sourceType: "aggregator",
      registeredBrands: ["ZES"],
      catalogAuthority: "epdk",
    });

    expect(models.CpoSourceConfigModel.updateMany).toHaveBeenCalledWith(
      { catalogAuthority: "epdk", licenseNumber: { $nin: ["LIC-1"] } },
      expect.objectContaining({
        $set: expect.objectContaining({
          enabled: false,
          licenseStatus: null,
          lastRunStatus: "partial",
          lastRunMessage: "license_not_active_in_current_epdk_catalog",
        }),
      }),
    );

    expect(synced).toEqual([
      {
        id: "source_legacy_zes",
        cpoKey: "legacy_zes",
        cpoName: "ZES",
        enabled: true,
      },
    ]);

    // Empty seeds skips bulkWrite and updateMany
    vi.clearAllMocks();
    models.CpoSourceConfigModel._lean.findLean.mockResolvedValueOnce([]);
    await repository.syncSourceConfigs([]);
    expect(models.CpoSourceConfigModel.bulkWrite).not.toHaveBeenCalled();
    expect(models.CpoSourceConfigModel.updateMany).not.toHaveBeenCalled();
  });

  it("ensures and lists source configs with filters", async () => {
    const { repository, models } = await loadRepositoryHarness();
    models.CpoSourceConfigModel._lean.findLean.mockResolvedValue([
      { _id: "1", __v: 0, cpoKey: "zes", enabled: true },
    ] as any);

    await repository.ensureSourceConfigs([" ZES ", "zes", ""]);
    expect(models.CpoSourceConfigModel.bulkWrite).toHaveBeenCalledTimes(1);

    vi.clearAllMocks();
    models.CpoSourceConfigModel._lean.findLean.mockResolvedValue([]);
    await repository.listSourceConfigs({
      tenantId: " tenant-1 ",
      includeDisabled: false,
      cpoKeys: ["ZES"],
      supportedCpoKeys: ["ESARJ"],
    });

    expect(models.CpoSourceConfigModel.find).toHaveBeenLastCalledWith({
      tenantId: "tenant-1",
      enabled: true,
      cpoKey: { $in: ["zes", "esarj"] },
    });
  });

  it("upserts, toggles, and applies pipeline outcomes to source configs", async () => {
    const { repository, models } = await loadRepositoryHarness();

    await expect(repository.upsertSourceConfig("   ", {})).rejects.toThrow("cpoKey is required.");

    models.CpoRegistryModel._lean.findOneLean.mockResolvedValueOnce({
      cpoKey: "zes",
      cpoName: "ZES Registry",
      sourceType: "official",
      pricingUrl: "https://zes.example/prices",
    } as any);
    models.CpoSourceConfigModel._lean.findOneAndUpdateLean.mockResolvedValueOnce({
      _id: "m1",
      __v: 2,
      id: "source_zes",
      cpoKey: "zes",
      enabled: false,
    } as any);

    const toggled = await repository.toggleSourceConfig(" ZES ", false);
    expect(toggled).toEqual({ id: "source_zes", cpoKey: "zes", enabled: false });
    expect(models.CpoSourceConfigModel.findOneAndUpdate).toHaveBeenCalledWith(
      { cpoKey: "zes" },
      expect.objectContaining({
        $set: expect.objectContaining({ enabled: false, tenantId: "zes" }),
        $setOnInsert: expect.objectContaining({
          cpoName: "ZES Registry",
          targetUrlHint: "https://zes.example/prices",
        }),
      }),
      { upsert: true, returnDocument: "after", setDefaultsOnInsert: true },
    );

    models.CpoSourceConfigModel._lean.findOneAndUpdateLean.mockResolvedValueOnce({
      id: "source_esarj",
      cpoKey: "esarj",
    } as any);
    await repository.upsertSourceConfig("esarj", {
      cpoName: "",
      legalNameShort: "",
      enabled: true,
      priority: 15.9,
      scraperKey: "",
      sourceType: "aggregator",
      targetUrlHint: "",
    });
    expect(models.CpoSourceConfigModel.findOneAndUpdate).toHaveBeenLastCalledWith(
      { cpoKey: "esarj" },
      expect.objectContaining({
        $set: expect.objectContaining({
          cpoName: "ESARJ",
          legalNameShort: null,
          enabled: true,
          priority: 15,
          scraperKey: "esarj",
          sourceType: "aggregator",
          targetUrlHint: null,
        }),
      }),
      expect.any(Object),
    );

    await repository.applyPipelineSourceOutcomes([]);
    expect(models.CpoSourceConfigModel.bulkWrite).not.toHaveBeenCalled();

    await repository.applyPipelineSourceOutcomes([
      {
        tenantId: "zes",
        cpoKey: "ZES",
        status: "partial",
        persisted: true,
        notifications: 0,
        changedLines: 0,
        netDeltaTlPerKwh: 0,
        maxAbsoluteDeltaPercent: null,
        error: "  timeout  ",
      },
    ]);
    expect(models.CpoSourceConfigModel.bulkWrite).toHaveBeenCalledTimes(1);
  });

  it("ingests review transactionally for both new and unchanged snapshots", async () => {
    const { repository, models, session, withMongoTransaction } = await loadRepositoryHarness();

    const review = makeReview({
      cpoKey: "Şarj",
      lines: [
        {
          categoryName: "DC Hızlı",
          tariffCode: "DC-01",
          connectorLabel: "DC CCS 180",
          connectorType: "dc",
          unitPriceTlPerKwh: 14.5,
          powerKwMin: 60,
          powerKwMax: 180,
          currency: "TRY",
          unit: "TL/kWh",
        },
        {
          categoryName: "Other",
          tariffCode: "",
          connectorLabel: "",
          connectorType: "weird" as any,
          unitPriceTlPerKwh: 9,
          powerKwMin: null,
          powerKwMax: null,
          currency: "TRY",
          unit: "TL/kWh",
        },
      ],
    });

    models.CpoRegistryModel._lean.findOneLean.mockResolvedValueOnce({
      latestPricingSnapshotId: "pricing_prev",
      latestPolicySnapshotId: "policy_prev",
    } as any);

    const first = await repository.ingestReview(review, []);
    expect(withMongoTransaction).toHaveBeenCalledTimes(1);
    expect(first.previousPricingSnapshotId).toBe("pricing_prev");
    expect(first.previousPolicySnapshotId).toBe("policy_prev");
    expect(first.pricingChanged).toBe(true);
    expect(first.policyChanged).toBe(true);
    expect(models.CpoPricingProductModel.bulkWrite).toHaveBeenCalledWith(
      expect.any(Array),
      { ordered: false, session },
    );
    expect(models.CpoPricingLineModel.insertMany).toHaveBeenCalledWith(expect.any(Array), { session });
    expect(models.CpoPolicyClauseModel.insertMany).toHaveBeenCalledWith(expect.any(Array), { session });
    expect(models.CpoReviewEventModel.create).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          notes: ["note one"],
          warnings: ["warn one"],
        }),
      ],
      { session },
    );

    // Unchanged snapshots (upsertedCount: 0) skip product/line/clause inserts
    vi.clearAllMocks();
    models.CpoPricingSnapshotModel.updateOne.mockResolvedValueOnce({ upsertedCount: 0 } as any);
    models.CpoPolicySnapshotModel.updateOne.mockResolvedValueOnce({ upsertedCount: 0 } as any);

    const second = await repository.ingestReview(makeReview({ policy: { clauses: {} } }), []);
    expect(second.pricingChanged).toBe(false);
    expect(second.policyChanged).toBe(false);
    expect(models.CpoPricingProductModel.bulkWrite).not.toHaveBeenCalled();
    expect(models.CpoPricingLineModel.insertMany).not.toHaveBeenCalled();
    expect(models.CpoPolicyClauseModel.insertMany).not.toHaveBeenCalled();
  });

  it("creates comparisons and notifications across missing, first-run, warning (>=20%), and info (<20%) scenarios", async () => {
    const { repository, models, session } = await loadRepositoryHarness();

    const baseIngest: CpoPricingIngestResult = {
      cpoKey: "zes",
      reviewEventId: "rev-1",
      previousPricingSnapshotId: null,
      previousPolicySnapshotId: null,
      pricingSnapshotId: "ps-1",
      policySnapshotId: "pol-1",
      pricingChanged: true,
      policyChanged: true,
      invariantViolations: [],
    };

    // Missing referenced docs -> returns null comparison
    const missing = await repository.createComparisonAndNotifications(baseIngest);
    expect(missing).toEqual({ comparison: null, notifications: [] });

    // Setup existing snapshot/review/registry docs
    const setupFoundDocs = () => {
      models.CpoPricingSnapshotModel._lean.findOneLean.mockResolvedValueOnce({ id: "ps-1" } as any);
      models.CpoPolicySnapshotModel._lean.findOneLean.mockResolvedValueOnce({ id: "pol-1" } as any);
      models.CpoReviewEventModel._lean.findOneLean.mockResolvedValueOnce({ id: "rev-1" } as any);
      models.CpoRegistryModel._lean.findOneLean.mockResolvedValueOnce({ cpoKey: "zes", cpoName: "ZES" } as any);
    };

    // First-run (no previous snapshot)
    setupFoundDocs();
    models.CpoPricingLineModel._lean.findLean.mockResolvedValueOnce([]);
    const firstRun = await repository.createComparisonAndNotifications(baseIngest);
    expect(firstRun.comparison?.comparison.hasPriceChange).toBe(false);
    expect(firstRun.comparison?.comparison.hasPolicyChange).toBe(false);
    expect(firstRun.notifications).toEqual([]);
    expect(models.CpoPriceComparisonModel.create).toHaveBeenCalledWith([expect.any(Object)], { session });
    expect(models.CpoComparisonLineModel.insertMany).not.toHaveBeenCalled();
    expect(models.CpoNotificationModel.insertMany).not.toHaveBeenCalled();

    // Price jump >= 20% + policy change -> warning notification
    vi.clearAllMocks();
    setupFoundDocs();
    models.CpoPricingLineModel._lean.findLean
      .mockResolvedValueOnce([
        {
          id: "to-1",
          cpoKey: "zes",
          pricingSnapshotId: "ps-2",
          productId: "p1",
          categoryName: "AC",
          tariffCode: "AC-01",
          connectorLabel: "AC-01",
          connectorType: "ac",
          unitPriceTlPerKwh: 13,
          powerKwMin: null,
          powerKwMax: null,
          currency: "TRY",
          unit: "TL/kWh",
        },
      ] as any)
      .mockResolvedValueOnce([
        {
          id: "from-1",
          cpoKey: "zes",
          pricingSnapshotId: "ps-1",
          productId: "p1",
          categoryName: "AC",
          tariffCode: "AC-01",
          connectorLabel: "AC-01",
          connectorType: "ac",
          unitPriceTlPerKwh: 10,
          powerKwMin: null,
          powerKwMax: null,
          currency: "TRY",
          unit: "TL/kWh",
        },
      ] as any);

    const highChange = await repository.createComparisonAndNotifications({
      ...baseIngest,
      previousPricingSnapshotId: "ps-1",
      previousPolicySnapshotId: "pol-0",
      pricingSnapshotId: "ps-2",
    });
    expect(highChange.comparison?.comparison.hasPriceChange).toBe(true);
    expect(highChange.comparison?.comparison.hasPolicyChange).toBe(true);
    expect(highChange.comparison?.comparison.increasedLinesCount).toBe(1);
    expect(highChange.notifications).toHaveLength(1);
    expect(highChange.notifications[0].level).toBe("warning");
    expect(highChange.notifications[0].message).toContain("30.00%");
    expect(models.CpoComparisonLineModel.insertMany).toHaveBeenCalledTimes(1);
    expect(models.CpoNotificationModel.insertMany).toHaveBeenCalledTimes(1);

    // Added-only line (no old price -> maxAbsoluteDeltaPercent is null) -> info notification with "n/a"
    vi.clearAllMocks();
    setupFoundDocs();
    models.CpoPricingLineModel._lean.findLean
      .mockResolvedValueOnce([
        {
          id: "to-2",
          cpoKey: "zes",
          pricingSnapshotId: "ps-2",
          productId: "p2",
          categoryName: "DC",
          tariffCode: "DC-NEW",
          connectorLabel: "DC-NEW",
          connectorType: "dc",
          unitPriceTlPerKwh: 12,
          powerKwMin: null,
          powerKwMax: null,
          currency: "TRY",
          unit: "TL/kWh",
        },
      ] as any)
      .mockResolvedValueOnce([]);

    const addedOnly = await repository.createComparisonAndNotifications({
      ...baseIngest,
      previousPricingSnapshotId: "ps-1",
      previousPolicySnapshotId: "pol-1",
    });
    expect(addedOnly.comparison?.comparison.addedLinesCount).toBe(1);
    expect(addedOnly.notifications[0].level).toBe("info");
    expect(addedOnly.notifications[0].message).toContain("max % change=n/a");
  });

  it("queries latest comparison, notifications, latest view, and bounded history", async () => {
    const { repository, models } = await loadRepositoryHarness();

    // getLatestComparisonByCpo null & populated
    await expect(repository.getLatestComparisonByCpo("zes")).resolves.toBeNull();

    models.CpoPriceComparisonModel._lean.findOneLean.mockResolvedValueOnce({
      _id: "m-cmp",
      __v: 0,
      id: "cmp-1",
      cpoKey: "zes",
    } as any);
    models.CpoComparisonLineModel._lean.findLean.mockResolvedValueOnce([
      {
        _id: "m-line",
        __v: 0,
        id: "cmp-1_line_001",
        comparisonId: "cmp-1",
        cpoKey: "zes",
        changeType: "increase",
        tariffCode: "AC-01",
      },
    ] as any);
    const cmp = await repository.getLatestComparisonByCpo(" ZES ");
    expect(cmp).toEqual({
      comparison: { id: "cmp-1", cpoKey: "zes" },
      lineChanges: [{ changeType: "increase", tariffCode: "AC-01" }],
    });

    // listNotifications & acknowledgeNotification
    models.CpoNotificationModel._lean.findLean.mockResolvedValueOnce([
      { _id: "n1", __v: 0, id: "notif-1", cpoKey: "zes", acknowledgedAt: null },
    ] as any);
    const open = await repository.listNotifications();
    expect(models.CpoNotificationModel.find).toHaveBeenLastCalledWith({ acknowledgedAt: null });
    expect(open).toEqual([{ id: "notif-1", cpoKey: "zes", acknowledgedAt: null }]);

    models.CpoNotificationModel._lean.findLean.mockResolvedValueOnce([]);
    await repository.listNotifications(" ZES ", true);
    expect(models.CpoNotificationModel.find).toHaveBeenLastCalledWith({ cpoKey: "zes" });

    await expect(repository.acknowledgeNotification("notif-missing")).resolves.toBeNull();
    models.CpoNotificationModel._lean.findOneAndUpdateLean.mockResolvedValueOnce({
      _id: "n1",
      __v: 0,
      id: "notif-1",
      acknowledgedAt: "2026-02-20T12:00:00.000Z",
    } as any);
    const acked = await repository.acknowledgeNotification(" notif-1 ");
    expect(acked).toEqual({ id: "notif-1", acknowledgedAt: "2026-02-20T12:00:00.000Z" });

    // getLatestByCpo
    await expect(repository.getLatestByCpo("zes")).resolves.toBeNull();
    models.CpoRegistryModel.aggregate.mockResolvedValueOnce([{ cpo: { cpoKey: "zes" } }] as any);
    await expect(repository.getLatestByCpo(" ZES ")).resolves.toEqual({ cpo: { cpoKey: "zes" } });

    // getHistoryByCpo limit clamping
    models.CpoReviewEventModel.aggregate.mockResolvedValueOnce([{ reviewEvent: { id: "r1" } }] as any);
    const history = await repository.getHistoryByCpo(" ZES ", 500);
    expect(history).toEqual([{ reviewEvent: { id: "r1" } }]);
    const pipeline = models.CpoReviewEventModel.aggregate.mock.calls[0][0] as any[];
    expect(pipeline.find((stage) => "$limit" in stage)).toEqual({ $limit: 200 });

    models.CpoReviewEventModel.aggregate.mockResolvedValueOnce([]);
    await repository.getHistoryByCpo("zes", Number.NaN);
    const fallbackPipeline = models.CpoReviewEventModel.aggregate.mock.calls[1][0] as any[];
    expect(fallbackPipeline.find((stage) => "$limit" in stage)).toEqual({ $limit: 20 });
  });
});
