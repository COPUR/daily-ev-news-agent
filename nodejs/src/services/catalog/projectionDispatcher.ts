import os from "node:os";
import { env } from "../../config/env.js";
import { catalogErrorMessage, catalogLogger } from "./observability.js";
import type { CatalogProjectionOutboxPort, CatalogProjectionPort } from "./ports.js";

export type CatalogProjectionDispatcherStatus = {
  enabled: boolean;
  running: boolean;
  configured: boolean;
  workerId: string;
};

function retryDelayMs(attempt: number): number {
  return Math.min(60_000, 1_000 * (2 ** Math.min(Math.max(0, attempt - 1), 6)));
}

function productIdFromPayload(payload: Record<string, unknown>): string | null {
  const productId = String(payload?.productId || "").trim();
  return productId || null;
}

export class CatalogProjectionDispatcher {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private readonly workerId = `${process.env.HOSTNAME || os.hostname()}-${process.pid}-catalog-projection`;

  constructor(
    private readonly outbox: CatalogProjectionOutboxPort,
    private readonly projection: CatalogProjectionPort | null,
  ) {}

  getStatus(): CatalogProjectionDispatcherStatus {
    return {
      enabled: env.CATALOG_PROJECTION_DISPATCHER_ENABLED,
      running: this.running,
      configured: Boolean(this.projection),
      workerId: this.workerId,
    };
  }

  start(): CatalogProjectionDispatcherStatus {
    if (!env.CATALOG_PROJECTION_DISPATCHER_ENABLED) return this.getStatus();
    if (!this.projection) {
      catalogLogger.error(this.getStatus(), "catalog_projection_dispatcher_unconfigured");
      return this.getStatus();
    }
    if (this.timer) return this.getStatus();
    const tick = async () => {
      try {
        await this.dispatchOnce();
      } catch (error) {
        catalogLogger.error({ error: catalogErrorMessage(error) }, "catalog_projection_dispatcher_tick_failed");
      }
    };
    this.timer = setInterval(() => void tick(), Math.max(250, env.CATALOG_PROJECTION_POLL_INTERVAL_MS));
    void tick();
    catalogLogger.info(this.getStatus(), "catalog_projection_dispatcher_started");
    return this.getStatus();
  }

  async dispatchOnce(): Promise<number> {
    if (!env.CATALOG_PROJECTION_DISPATCHER_ENABLED || !this.projection || this.running) return 0;
    this.running = true;
    try {
      const events = await this.outbox.claimProjectionEvents({
        workerId: this.workerId,
        limit: env.CATALOG_PROJECTION_BATCH_SIZE,
        claimTtlMs: env.CATALOG_PROJECTION_CLAIM_TTL_MS,
      });
      for (const event of events) {
        try {
          if (event.eventType !== "catalog.product.changed") {
            throw new Error(`Unsupported catalog projection event type: ${event.eventType}`);
          }
          const productId = productIdFromPayload(event.payload) || event.aggregateId;
          const product = await this.outbox.getProduct(productId);
          if (product) await this.projection.projectProduct(product);
          await this.outbox.markProjectionDispatched(event.id);
        } catch (error) {
          await this.outbox.markProjectionFailed(event.id, catalogErrorMessage(error), retryDelayMs(event.attempts));
        }
      }
      return events.length;
    } finally {
      this.running = false;
    }
  }

  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.projection?.close();
    catalogLogger.info(this.getStatus(), "catalog_projection_dispatcher_stopped");
  }
}
