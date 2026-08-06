import crypto from "node:crypto";
import type { ClientSession } from "mongoose";
import { env } from "../../config/env.js";
import { ensureMongoIndexes, withMongoTransaction } from "../../infrastructure/mongodb/connection.js";
import {
  CatalogCategoryModel,
  CatalogImportJobModel,
  CatalogMigrationRunModel,
  CatalogOutboxEventModel,
  CatalogProductModel,
  CatalogVendorModel,
  CatalogWarehouseModel,
} from "../../infrastructure/mongodb/models.js";
import type { CatalogBrokerOutboxPort, CatalogPersistencePort, CatalogProjectionOutboxPort } from "./ports.js";
import type {
  CatalogBrokerOutboxEvent,
  CatalogBrokerOutboxStats,
  CatalogImportResult,
  CatalogMigrationResult,
  CatalogNormalizedImport,
  CatalogOutboxEvent,
  CatalogOutboxStats,
  CatalogProductView,
  CatalogReclassifyInput,
} from "./types.js";

type MongoRecord = Record<string, any>;

function catalogError(statusCode: number, code: string, message: string) {
  const error = new Error(message) as Error & { statusCode?: number; code?: string };
  error.statusCode = statusCode;
  error.code = code;
  return error;
}

function isDuplicateKey(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && Number((error as { code?: unknown }).code) === 11000);
}

function toImportResult(row: MongoRecord, reused: boolean): CatalogImportResult {
  const summary = row.summary && typeof row.summary === "object" ? row.summary as MongoRecord : {};
  return {
    importId: String(row.id), reused, status: String(row.status),
    createdProducts: Number(summary.createdProducts || 0), updatedProducts: Number(summary.updatedProducts || 0),
    unchangedProducts: Number(summary.unchangedProducts || 0), outboxEvents: Number(summary.outboxEvents || 0),
  };
}

function migrationHash(input: CatalogReclassifyInput): string {
  return crypto.createHash("sha256").update(JSON.stringify({
    actorId: input.actorId, fromCategoryCode: input.fromCategoryCode,
    toCategoryCode: input.toCategoryCode, productIds: [...input.productIds].sort(),
  })).digest("hex");
}

function inventoryView(value: unknown): Array<{ warehouseCode: string; quantity: string }> {
  return (Array.isArray(value) ? value as MongoRecord[] : [])
    .map((item) => ({ warehouseCode: String(item.warehouseCode), quantity: String(item.quantity) }))
    .sort((left, right) => left.warehouseCode.localeCompare(right.warehouseCode));
}

function toProductView(row: MongoRecord): CatalogProductView {
  return {
    id: String(row.id), vendorCode: String(row.vendorCode), sku: String(row.sku), categoryCode: String(row.categoryCode),
    name: String(row.name), description: row.description == null ? null : String(row.description),
    priceCents: String(row.priceCents), version: Number(row.version), inventory: inventoryView(row.inventory),
    updatedAt: (row.updatedAt instanceof Date ? row.updatedAt : new Date(row.updatedAt)).toISOString(),
  };
}

function inventoriesEqual(left: unknown, right: Array<{ warehouseCode: string; quantity: bigint }>): boolean {
  const a = inventoryView(left);
  const b = right.map((item) => ({ warehouseCode: item.warehouseCode, quantity: String(item.quantity) }))
    .sort((x, y) => x.warehouseCode.localeCompare(y.warehouseCode));
  return JSON.stringify(a) === JSON.stringify(b);
}

async function createProductChangedEvent(session: ClientSession, productId: string, productVersion: number, reason: string) {
  await CatalogOutboxEventModel.create([{
    id: crypto.randomUUID(), aggregateId: productId, aggregateVersion: productVersion,
    eventType: "catalog.product.changed", payload: { productId, reason }, projection: {}, broker: {},
  }], { session });
}

function toProjectionEvent(row: MongoRecord): CatalogOutboxEvent {
  return {
    id: String(row.id), aggregateId: String(row.aggregateId), aggregateVersion: Number(row.aggregateVersion),
    eventType: String(row.eventType), payload: row.payload as Record<string, unknown>, attempts: Number(row.projection?.attempts || 0),
  };
}

function toBrokerEvent(row: MongoRecord): CatalogBrokerOutboxEvent {
  return {
    ...toProjectionEvent(row), deliveryId: String(row.broker?.id), attempts: Number(row.broker?.attempts || 0),
    occurredAt: (row.createdAt instanceof Date ? row.createdAt : new Date(row.createdAt)).toISOString(),
  };
}

async function statusStats(path: "projection.status" | "broker.status"): Promise<CatalogOutboxStats> {
  const rows = await CatalogOutboxEventModel.aggregate<{ _id: string; count: number }>([
    { $group: { _id: `$${path}`, count: { $sum: 1 } } },
  ]);
  const counts = new Map(rows.map((row) => [row._id, row.count]));
  return { pending: counts.get("pending") || 0, processing: counts.get("processing") || 0,
    dispatched: counts.get("dispatched") || 0, failed: counts.get("failed") || 0, dead: counts.get("dead") || 0 };
}

export class CatalogMongooseAdapter implements CatalogPersistencePort, CatalogProjectionOutboxPort, CatalogBrokerOutboxPort {
  private async existingImport(input: CatalogNormalizedImport): Promise<MongoRecord | null> {
    return CatalogImportJobModel.findOne({ vendorCode: input.vendorCode, idempotencyKey: input.idempotencyKey }).lean() as Promise<MongoRecord | null>;
  }

  async importCatalog(input: CatalogNormalizedImport): Promise<CatalogImportResult> {
    try {
      return await withMongoTransaction(async (session) => {
        await CatalogVendorModel.updateOne({ code: input.vendorCode }, { $set: { displayName: input.vendorDisplayName }, $setOnInsert: { code: input.vendorCode } }, { upsert: true, session });
        const existing = await CatalogImportJobModel.findOne({ vendorCode: input.vendorCode, idempotencyKey: input.idempotencyKey }).session(session).lean() as MongoRecord | null;
        if (existing) {
          if (existing.sourceSha256 !== input.sourceSha256) throw catalogError(409, "catalog_idempotency_conflict", "Idempotency key was already used for a different import payload.");
          return toImportResult(existing, true);
        }
        const importId = crypto.randomUUID();
        await CatalogImportJobModel.create([{ id: importId, vendorCode: input.vendorCode, idempotencyKey: input.idempotencyKey, sourceSha256: input.sourceSha256, status: "running" }], { session });
        let createdProducts = 0;
        let updatedProducts = 0;
        let unchangedProducts = 0;
        let outboxEvents = 0;

        for (const item of input.items) {
          await CatalogCategoryModel.updateOne({ code: item.category.code }, { $set: { displayName: item.category.displayName }, $setOnInsert: { code: item.category.code } }, { upsert: true, session });
          for (const warehouse of item.inventory) {
            await CatalogWarehouseModel.updateOne({ code: warehouse.warehouseCode }, { $set: { name: warehouse.warehouseName }, $setOnInsert: { code: warehouse.warehouseCode } }, { upsert: true, session });
          }
          const existingProduct = await CatalogProductModel.findOne({ vendorCode: input.vendorCode, sku: item.sku }).session(session).lean() as MongoRecord | null;
          const changed = !existingProduct
            || String(existingProduct.name) !== item.name
            || (existingProduct.description == null ? null : String(existingProduct.description)) !== item.description
            || String(existingProduct.categoryCode) !== item.category.code
            || String(existingProduct.priceCents) !== String(item.priceCents)
            || !inventoriesEqual(existingProduct.inventory, item.inventory);
          let productId: string;
          let version: number;
          if (!existingProduct) {
            productId = crypto.randomUUID();
            version = 1;
            await CatalogProductModel.create([{
              id: productId, vendorCode: input.vendorCode, sku: item.sku, categoryCode: item.category.code,
              name: item.name, description: item.description, priceCents: item.priceCents, version,
              inventory: item.inventory.map((entry) => ({ warehouseCode: entry.warehouseCode, quantity: entry.quantity })),
            }], { session });
            createdProducts += 1;
          } else {
            productId = String(existingProduct.id);
            version = Number(existingProduct.version);
            if (changed) {
              const nextVersion = version + 1;
              const result = await CatalogProductModel.updateOne(
                { id: productId, version },
                { $set: { categoryCode: item.category.code, name: item.name, description: item.description, priceCents: item.priceCents,
                  inventory: item.inventory.map((entry) => ({ warehouseCode: entry.warehouseCode, quantity: entry.quantity })), version: nextVersion } },
                { session },
              );
              if (result.matchedCount !== 1) throw catalogError(409, "catalog_import_conflict", `Product changed during import: ${productId}`);
              version = nextVersion;
              updatedProducts += 1;
            } else {
              unchangedProducts += 1;
            }
          }
          if (changed) {
            await createProductChangedEvent(session, productId, version, existingProduct ? "import_updated" : "import_created");
            outboxEvents += 1;
          }
        }

        const summary = { createdProducts, updatedProducts, unchangedProducts, outboxEvents };
        const completed = await CatalogImportJobModel.findOneAndUpdate({ id: importId, status: "running" }, { $set: { status: "succeeded", summary } }, { returnDocument: "after", session }).lean() as MongoRecord | null;
        if (!completed) throw new Error(`Catalog import ${importId} could not be completed.`);
        return toImportResult(completed, false);
      });
    } catch (error) {
      if (!isDuplicateKey(error)) throw error;
      const existing = await this.existingImport(input);
      if (!existing) throw error;
      if (existing.sourceSha256 !== input.sourceSha256) throw catalogError(409, "catalog_idempotency_conflict", "Idempotency key was already used for a different import payload.");
      return toImportResult(existing, true);
    }
  }

  async reclassifyCategory(input: CatalogReclassifyInput): Promise<CatalogMigrationResult> {
    const requestSha256 = migrationHash(input);
    return withMongoTransaction(async (session) => {
      const existing = await CatalogMigrationRunModel.findOne({ idempotencyKey: input.idempotencyKey }).session(session).lean() as MongoRecord | null;
      if (existing) {
        if (existing.requestSha256 !== requestSha256) throw catalogError(409, "catalog_idempotency_conflict", "Idempotency key was already used for a different migration request.");
        return { runId: String(existing.id), reused: true, status: String(existing.status), changedProducts: Array.isArray(existing.changes) ? existing.changes.length : 0 };
      }
      const categories = await CatalogCategoryModel.countDocuments({ code: { $in: [input.fromCategoryCode, input.toCategoryCode] } }).session(session);
      if (categories !== 2) throw catalogError(404, "catalog_category_not_found", "Both source and destination categories must exist before migration.");
      const products = await CatalogProductModel.find({ id: { $in: input.productIds }, categoryCode: input.fromCategoryCode }).sort({ id: 1 }).session(session).lean() as MongoRecord[];
      if (products.length !== input.productIds.length) throw catalogError(409, "catalog_migration_precondition_failed", "Every requested product must still belong to the source category.");
      const runId = crypto.randomUUID();
      const changes: MongoRecord[] = [];
      for (const product of products) {
        const expectedVersion = Number(product.version);
        const appliedVersion = expectedVersion + 1;
        const updated = await CatalogProductModel.updateOne({ id: product.id, categoryCode: input.fromCategoryCode, version: expectedVersion }, { $set: { categoryCode: input.toCategoryCode, version: appliedVersion } }, { session });
        if (updated.matchedCount !== 1) throw catalogError(409, "catalog_migration_conflict", `Product changed during migration: ${product.id}`);
        changes.push({ productId: product.id, oldCategoryCode: input.fromCategoryCode, newCategoryCode: input.toCategoryCode, expectedVersion, appliedVersion });
        await createProductChangedEvent(session, String(product.id), appliedVersion, "category_migrated");
      }
      await CatalogMigrationRunModel.create([{
        id: runId, idempotencyKey: input.idempotencyKey, requestSha256, actorId: input.actorId,
        migrationType: "category_reclassification", status: "applied", fromCategoryCode: input.fromCategoryCode,
        toCategoryCode: input.toCategoryCode, completedAt: new Date(), changes,
      }], { session });
      return { runId, reused: false, status: "applied", changedProducts: changes.length };
    });
  }

  async rollbackMigration(runId: string, actorId: string): Promise<CatalogMigrationResult> {
    return withMongoTransaction(async (session) => {
      const run = await CatalogMigrationRunModel.findOne({ id: runId }).session(session).lean() as MongoRecord | null;
      if (!run) throw catalogError(404, "catalog_migration_not_found", "Catalog migration was not found.");
      const changes = Array.isArray(run.changes) ? run.changes as MongoRecord[] : [];
      if (run.status === "rolled_back") return { runId, reused: true, status: "rolled_back", changedProducts: changes.length };
      if (run.status !== "applied") throw catalogError(409, "catalog_migration_not_rollbackable", "Only an applied migration may be rolled back.");
      const rolledBackAt = new Date();
      for (const change of changes) {
        const nextVersion = Number(change.appliedVersion) + 1;
        const updated = await CatalogProductModel.updateOne(
          { id: change.productId, categoryCode: change.newCategoryCode, version: change.appliedVersion },
          { $set: { categoryCode: change.oldCategoryCode, version: nextVersion } }, { session },
        );
        if (updated.matchedCount !== 1) throw catalogError(409, "catalog_rollback_conflict", `Product changed after migration: ${change.productId}`);
        await createProductChangedEvent(session, String(change.productId), nextVersion, "category_migration_rolled_back");
      }
      const updated = await CatalogMigrationRunModel.updateOne({ id: runId, status: "applied" }, {
        $set: { status: "rolled_back", rolledBackAt, rollbackActorId: actorId, "changes.$[].rolledBackAt": rolledBackAt },
      }, { session });
      if (updated.matchedCount !== 1) throw catalogError(409, "catalog_rollback_conflict", "Migration changed during rollback.");
      return { runId, reused: false, status: "rolled_back", changedProducts: changes.length };
    });
  }

  async getProduct(productId: string): Promise<CatalogProductView | null> {
    const row = await CatalogProductModel.findOne({ id: productId }).lean() as MongoRecord | null;
    return row ? toProductView(row) : null;
  }

  async getOutboxStats(): Promise<CatalogOutboxStats> { return statusStats("projection.status"); }
  async getBrokerOutboxStats(): Promise<CatalogBrokerOutboxStats> { return statusStats("broker.status"); }

  async claimProjectionEvents(args: { workerId: string; limit: number; claimTtlMs: number }): Promise<CatalogOutboxEvent[]> {
    const now = new Date();
    await CatalogOutboxEventModel.updateMany(
      { "projection.status": "processing", "projection.claimedAt": { $lte: new Date(now.getTime() - Math.max(10_000, args.claimTtlMs)) } },
      { $set: { "projection.status": "failed", "projection.claimedBy": null, "projection.claimedAt": null, "projection.nextAttemptAt": now, "projection.lastError": "stale_projection_claim_requeued" } },
    );
    const claimed: CatalogOutboxEvent[] = [];
    const limit = Math.max(1, Math.min(args.limit, 200));
    for (let index = 0; index < limit; index += 1) {
      const row = await CatalogOutboxEventModel.findOneAndUpdate(
        { "projection.status": { $in: ["pending", "failed"] }, "projection.nextAttemptAt": { $lte: now } },
        { $set: { "projection.status": "processing", "projection.claimedBy": args.workerId, "projection.claimedAt": now }, $inc: { "projection.attempts": 1 } },
        { sort: { "projection.nextAttemptAt": 1, createdAt: 1, id: 1 }, returnDocument: "after" },
      ).lean() as MongoRecord | null;
      if (!row) break;
      claimed.push(toProjectionEvent(row));
    }
    return claimed;
  }

  async markProjectionDispatched(eventId: string): Promise<void> {
    await CatalogOutboxEventModel.updateOne({ id: eventId, "projection.status": "processing" }, { $set: {
      "projection.status": "dispatched", "projection.dispatchedAt": new Date(), "projection.claimedBy": null,
      "projection.claimedAt": null, "projection.lastError": null,
    } });
  }

  async markProjectionFailed(eventId: string, error: string, retryDelayMs: number): Promise<void> {
    const current = await CatalogOutboxEventModel.findOne({ id: eventId }).select({ _id: 0, projection: 1 }).lean() as MongoRecord | null;
    if (!current || current.projection?.status !== "processing") return;
    const dead = Number(current.projection.attempts) >= 8;
    await CatalogOutboxEventModel.updateOne({ id: eventId, "projection.status": "processing" }, { $set: {
      "projection.status": dead ? "dead" : "failed", "projection.nextAttemptAt": dead ? new Date() : new Date(Date.now() + Math.max(1_000, retryDelayMs)),
      "projection.claimedBy": null, "projection.claimedAt": null, "projection.lastError": error.slice(0, 2_000),
    } });
  }

  async claimBrokerEvents(args: { workerId: string; limit: number; claimTtlMs: number }): Promise<CatalogBrokerOutboxEvent[]> {
    const now = new Date();
    await CatalogOutboxEventModel.updateMany(
      { "broker.status": "processing", "broker.claimedAt": { $lte: new Date(now.getTime() - Math.max(10_000, args.claimTtlMs)) } },
      { $set: { "broker.status": "failed", "broker.claimedBy": null, "broker.claimedAt": null, "broker.nextAttemptAt": now, "broker.lastError": "stale_catalog_broker_claim_requeued" } },
    );
    const claimed: CatalogBrokerOutboxEvent[] = [];
    const limit = Math.max(1, Math.min(args.limit, 200));
    for (let index = 0; index < limit; index += 1) {
      const row = await CatalogOutboxEventModel.findOneAndUpdate(
        { "broker.status": { $in: ["pending", "failed"] }, "broker.nextAttemptAt": { $lte: now } },
        { $set: { "broker.status": "processing", "broker.claimedBy": args.workerId, "broker.claimedAt": now }, $inc: { "broker.attempts": 1 } },
        { sort: { "broker.nextAttemptAt": 1, createdAt: 1, id: 1 }, returnDocument: "after" },
      ).lean() as MongoRecord | null;
      if (!row) break;
      claimed.push(toBrokerEvent(row));
    }
    return claimed;
  }

  async markBrokerDispatched(deliveryId: string): Promise<void> {
    await CatalogOutboxEventModel.updateOne({ "broker.id": deliveryId, "broker.status": "processing" }, { $set: {
      "broker.status": "dispatched", "broker.dispatchedAt": new Date(), "broker.claimedBy": null, "broker.claimedAt": null, "broker.lastError": null,
    } });
  }

  async markBrokerFailed(deliveryId: string, error: string, retryDelayMs: number): Promise<void> {
    const current = await CatalogOutboxEventModel.findOne({ "broker.id": deliveryId }).select({ _id: 0, broker: 1 }).lean() as MongoRecord | null;
    if (!current || current.broker?.status !== "processing") return;
    const dead = Number(current.broker.attempts) >= env.CATALOG_BROKER_MAX_ATTEMPTS;
    await CatalogOutboxEventModel.updateOne({ "broker.id": deliveryId, "broker.status": "processing" }, { $set: {
      "broker.status": dead ? "dead" : "failed", "broker.nextAttemptAt": dead ? new Date() : new Date(Date.now() + Math.max(1_000, retryDelayMs)),
      "broker.claimedBy": null, "broker.claimedAt": null, "broker.lastError": error.slice(0, 2_000),
    } });
  }
}

export async function ensureCatalogDatabaseGuards(): Promise<void> {
  await ensureMongoIndexes();
}
