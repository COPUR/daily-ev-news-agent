import crypto from "node:crypto";
import type { CatalogPersistencePort, CatalogProductCachePort } from "./ports.js";
import type {
  CatalogImportInput,
  CatalogImportResult,
  CatalogMigrationResult,
  CatalogNormalizedImport,
  CatalogNormalizedImportItem,
  CatalogProductView,
  CatalogReclassifyInput,
} from "./types.js";

const CODE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,119}$/;

function catalogValidationError(message: string) {
  const error = new Error(message) as Error & { statusCode?: number; code?: string };
  error.statusCode = 400;
  error.code = "catalog_validation_failed";
  return error;
}

function normalizeText(value: unknown, field: string, maxLength: number): string {
  const normalized = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!normalized) throw catalogValidationError(`${field} is required.`);
  if (normalized.length > maxLength) {
    throw catalogValidationError(`${field} must not exceed ${maxLength} characters.`);
  }
  return normalized;
}

function normalizeCode(value: unknown, field: string): string {
  const normalized = normalizeText(value, field, 120).toLowerCase();
  if (!CODE_PATTERN.test(normalized)) {
    throw catalogValidationError(`${field} contains unsupported characters.`);
  }
  return normalized;
}

function normalizeNonNegativeInteger(value: unknown, field: string): bigint {
  const raw = String(value ?? "").trim();
  if (!raw) throw catalogValidationError(`${field} is required.`);
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw catalogValidationError(`${field} must be a non-negative safe integer.`);
  }
  return BigInt(parsed);
}

function normalizeOptionalText(value: unknown, field: string, maxLength: number): string | null {
  const normalized = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!normalized) return null;
  if (normalized.length > maxLength) {
    throw catalogValidationError(`${field} must not exceed ${maxLength} characters.`);
  }
  return normalized;
}

function stableImportHash(input: Omit<CatalogNormalizedImport, "sourceSha256">): string {
  const normalized = {
    vendorCode: input.vendorCode,
    vendorDisplayName: input.vendorDisplayName,
    items: [...input.items]
      .sort((left, right) => left.sku.localeCompare(right.sku))
      .map((item) => ({
        ...item,
        priceCents: item.priceCents.toString(),
        inventory: [...item.inventory]
          .sort((left, right) => left.warehouseCode.localeCompare(right.warehouseCode))
          .map((inventory) => ({ ...inventory, quantity: inventory.quantity.toString() })),
      })),
  };
  return crypto.createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
}

function normalizeImportItem(value: CatalogImportInput["items"][number]): CatalogNormalizedImportItem {
  const inventory = Array.isArray(value?.inventory) ? value.inventory : [];
  if (!inventory.length) {
    throw catalogValidationError("Each catalog item requires at least one inventory record.");
  }
  const warehouseCodes = new Set<string>();
  const normalizedInventory = inventory.map((entry) => {
    const warehouseCode = normalizeCode(entry?.warehouseCode, "inventory.warehouseCode");
    if (warehouseCodes.has(warehouseCode)) {
      throw catalogValidationError(`Duplicate warehouseCode in item inventory: ${warehouseCode}`);
    }
    warehouseCodes.add(warehouseCode);
    return {
      warehouseCode,
      warehouseName: normalizeOptionalText(entry?.warehouseName, "inventory.warehouseName", 500) || warehouseCode,
      quantity: normalizeNonNegativeInteger(entry?.quantity, "inventory.quantity"),
    };
  });

  return {
    sku: normalizeCode(value?.sku, "item.sku"),
    name: normalizeText(value?.name, "item.name", 500),
    description: normalizeOptionalText(value?.description, "item.description", 20_000),
    category: {
      code: normalizeCode(value?.category?.code, "item.category.code"),
      displayName: normalizeOptionalText(value?.category?.displayName, "item.category.displayName", 500)
        || normalizeCode(value?.category?.code, "item.category.code"),
    },
    priceCents: normalizeNonNegativeInteger(value?.priceCents, "item.priceCents"),
    inventory: normalizedInventory,
  };
}

export function normalizeCatalogImport(input: CatalogImportInput): CatalogNormalizedImport {
  const rawItems = Array.isArray(input?.items) ? input.items : [];
  if (!rawItems.length || rawItems.length > 5_000) {
    throw catalogValidationError("items must contain between 1 and 5000 records.");
  }
  const items = rawItems.map(normalizeImportItem);
  const skus = new Set<string>();
  for (const item of items) {
    if (skus.has(item.sku)) {
      throw catalogValidationError(`Duplicate SKU in import payload: ${item.sku}`);
    }
    skus.add(item.sku);
  }

  const withoutHash = {
    vendorCode: normalizeCode(input?.vendorCode, "vendorCode"),
    vendorDisplayName: normalizeOptionalText(input?.vendorDisplayName, "vendorDisplayName", 500)
      || normalizeCode(input?.vendorCode, "vendorCode"),
    idempotencyKey: normalizeText(input?.idempotencyKey, "idempotencyKey", 180),
    items,
  };
  const suppliedHash = String(input?.sourceSha256 ?? "").trim().toLowerCase();
  if (suppliedHash && !/^[a-f0-9]{64}$/.test(suppliedHash)) {
    throw catalogValidationError("sourceSha256 must be a SHA-256 hex digest.");
  }
  return {
    ...withoutHash,
    sourceSha256: suppliedHash || stableImportHash(withoutHash),
  };
}

function normalizeMigration(input: CatalogReclassifyInput): CatalogReclassifyInput {
  const productIds = Array.isArray(input?.productIds)
    ? [...new Set(input.productIds.map((item) => String(item || "").trim()).filter(Boolean))]
    : [];
  if (!productIds.length || productIds.length > 1_000) {
    throw catalogValidationError("productIds must contain between 1 and 1000 unique IDs.");
  }
  const fromCategoryCode = normalizeCode(input?.fromCategoryCode, "fromCategoryCode");
  const toCategoryCode = normalizeCode(input?.toCategoryCode, "toCategoryCode");
  if (fromCategoryCode === toCategoryCode) {
    throw catalogValidationError("fromCategoryCode and toCategoryCode must differ.");
  }
  return {
    idempotencyKey: normalizeText(input?.idempotencyKey, "idempotencyKey", 180),
    actorId: normalizeText(input?.actorId, "actorId", 180),
    fromCategoryCode,
    toCategoryCode,
    productIds,
  };
}

export class CatalogApplicationService {
  private readonly cacheLoads = new Map<string, Promise<CatalogProductView | null>>();

  constructor(
    private readonly persistence: CatalogPersistencePort,
    private readonly cache: CatalogProductCachePort | null = null,
  ) {}

  importCatalog(input: CatalogImportInput): Promise<CatalogImportResult> {
    return this.persistence.importCatalog(normalizeCatalogImport(input));
  }

  reclassifyCategory(input: CatalogReclassifyInput): Promise<CatalogMigrationResult> {
    return this.persistence.reclassifyCategory(normalizeMigration(input));
  }

  rollbackMigration(runId: string, actorId: string): Promise<CatalogMigrationResult> {
    return this.persistence.rollbackMigration(
      normalizeText(runId, "runId", 180),
      normalizeText(actorId, "actorId", 180),
    );
  }

  async getProduct(productId: string): Promise<CatalogProductView | null> {
    const normalizedProductId = normalizeText(productId, "productId", 180);
    try {
      const cached = await this.cache?.getProduct(normalizedProductId);
      if (cached) return cached;
    } catch {
      // A cache outage must never turn a catalog read into an outage.
    }
    const existingLoad = this.cacheLoads.get(normalizedProductId);
    if (existingLoad) return existingLoad;

    const load = this.loadProductFromPersistence(normalizedProductId);
    this.cacheLoads.set(normalizedProductId, load);
    try {
      return await load;
    } finally {
      if (this.cacheLoads.get(normalizedProductId) === load) {
        this.cacheLoads.delete(normalizedProductId);
      }
    }
  }

  getOutboxStats() {
    return this.persistence.getOutboxStats();
  }

  getBrokerOutboxStats() {
    return this.persistence.getBrokerOutboxStats();
  }

  private async loadProductFromPersistence(productId: string): Promise<CatalogProductView | null> {
    const product = await this.persistence.getProduct(productId);
    if (!product) return null;
    try {
      await this.cache?.cacheProduct(product);
    } catch {
      // Cache-aside population is best effort; the committed database remains authoritative.
    }
    return product;
  }
}
