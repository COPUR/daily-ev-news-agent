export type CatalogCategoryInput = {
  code: string;
  displayName?: string;
};

export type CatalogInventoryInput = {
  warehouseCode: string;
  warehouseName?: string;
  quantity: number;
};

export type CatalogImportItemInput = {
  sku: string;
  name: string;
  description?: string | null;
  category: CatalogCategoryInput;
  priceCents: number;
  inventory: CatalogInventoryInput[];
};

export type CatalogImportInput = {
  vendorCode: string;
  vendorDisplayName?: string;
  idempotencyKey: string;
  sourceSha256?: string;
  items: CatalogImportItemInput[];
};

export type CatalogNormalizedImportItem = {
  sku: string;
  name: string;
  description: string | null;
  category: { code: string; displayName: string };
  priceCents: bigint;
  inventory: Array<{ warehouseCode: string; warehouseName: string; quantity: bigint }>;
};

export type CatalogNormalizedImport = {
  vendorCode: string;
  vendorDisplayName: string;
  idempotencyKey: string;
  sourceSha256: string;
  items: CatalogNormalizedImportItem[];
};

export type CatalogImportResult = {
  importId: string;
  reused: boolean;
  status: string;
  createdProducts: number;
  updatedProducts: number;
  unchangedProducts: number;
  outboxEvents: number;
};

export type CatalogProductView = {
  id: string;
  vendorCode: string;
  sku: string;
  categoryCode: string;
  name: string;
  description: string | null;
  priceCents: string;
  version: number;
  inventory: Array<{ warehouseCode: string; quantity: string }>;
  updatedAt: string;
};

export type CatalogReclassifyInput = {
  idempotencyKey: string;
  actorId: string;
  fromCategoryCode: string;
  toCategoryCode: string;
  productIds: string[];
};

export type CatalogMigrationResult = {
  runId: string;
  reused: boolean;
  status: string;
  changedProducts: number;
};

export type CatalogOutboxEvent = {
  id: string;
  aggregateId: string;
  aggregateVersion: number;
  eventType: string;
  payload: Record<string, unknown>;
  attempts: number;
};

export type CatalogBrokerOutboxEvent = CatalogOutboxEvent & {
  deliveryId: string;
  occurredAt: string;
};

export type CatalogOutboxStats = {
  pending: number;
  processing: number;
  dispatched: number;
  failed: number;
  dead: number;
};

export type CatalogBrokerOutboxStats = {
  pending: number;
  processing: number;
  dispatched: number;
  failed: number;
  dead: number;
};
