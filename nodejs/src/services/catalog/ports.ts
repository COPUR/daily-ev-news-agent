import type {
  CatalogImportResult,
  CatalogBrokerOutboxEvent,
  CatalogBrokerOutboxStats,
  CatalogMigrationResult,
  CatalogNormalizedImport,
  CatalogOutboxEvent,
  CatalogOutboxStats,
  CatalogProductView,
  CatalogReclassifyInput,
} from "./types.js";

export interface CatalogPersistencePort {
  importCatalog(input: CatalogNormalizedImport): Promise<CatalogImportResult>;
  reclassifyCategory(input: CatalogReclassifyInput): Promise<CatalogMigrationResult>;
  rollbackMigration(runId: string, actorId: string): Promise<CatalogMigrationResult>;
  getProduct(productId: string): Promise<CatalogProductView | null>;
  getOutboxStats(): Promise<CatalogOutboxStats>;
  getBrokerOutboxStats(): Promise<CatalogBrokerOutboxStats>;
}

export interface CatalogProjectionOutboxPort {
  claimProjectionEvents(args: { workerId: string; limit: number; claimTtlMs: number }): Promise<CatalogOutboxEvent[]>;
  markProjectionDispatched(eventId: string): Promise<void>;
  markProjectionFailed(eventId: string, error: string, retryDelayMs: number): Promise<void>;
  getProduct(productId: string): Promise<CatalogProductView | null>;
}

export interface CatalogProjectionPort {
  projectProduct(product: CatalogProductView): Promise<void>;
  close(): Promise<void>;
}

export interface CatalogBrokerOutboxPort {
  claimBrokerEvents(args: { workerId: string; limit: number; claimTtlMs: number }): Promise<CatalogBrokerOutboxEvent[]>;
  markBrokerDispatched(deliveryId: string): Promise<void>;
  markBrokerFailed(deliveryId: string, error: string, retryDelayMs: number): Promise<void>;
}

export interface CatalogEventPublisherPort {
  publish(event: CatalogBrokerOutboxEvent): Promise<void>;
  close(): Promise<void>;
}

export interface CatalogProductCachePort {
  getProduct(productId: string): Promise<CatalogProductView | null>;
  cacheProduct(product: CatalogProductView): Promise<void>;
}
