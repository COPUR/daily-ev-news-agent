import os from "node:os";
import { env } from "../../config/env.js";
import { catalogErrorMessage, catalogLogger } from "./observability.js";
import type { CatalogBrokerOutboxPort, CatalogEventPublisherPort } from "./ports.js";

export type CatalogBrokerDispatcherStatus = {
  enabled: boolean;
  running: boolean;
  configured: boolean;
  workerId: string;
};

function retryDelayMs(attempt: number): number {
  return Math.min(60_000, 1_000 * (2 ** Math.min(Math.max(0, attempt - 1), 6)));
}

export class CatalogBrokerDispatcher {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private stopping = false;
  private activeDispatch: Promise<number> | null = null;
  private stopPromise: Promise<void> | null = null;
  private readonly workerId = `${process.env.HOSTNAME || os.hostname()}-${process.pid}-catalog-broker`;

  constructor(
    private readonly outbox: CatalogBrokerOutboxPort,
    private readonly publisher: CatalogEventPublisherPort | null,
  ) {}

  getStatus(): CatalogBrokerDispatcherStatus {
    return {
      enabled: env.CATALOG_BROKER_DISPATCHER_ENABLED,
      running: this.running,
      configured: Boolean(this.publisher),
      workerId: this.workerId,
    };
  }

  start(): CatalogBrokerDispatcherStatus {
    if (!env.CATALOG_BROKER_DISPATCHER_ENABLED) return this.getStatus();
    if (!this.publisher) {
      catalogLogger.error(this.getStatus(), "catalog_broker_dispatcher_unconfigured");
      return this.getStatus();
    }
    if (this.stopPromise) return this.getStatus();
    if (this.timer) return this.getStatus();
    this.stopping = false;
    const tick = async () => {
      try {
        await this.dispatchOnce();
      } catch (error) {
        catalogLogger.error({ error: catalogErrorMessage(error) }, "catalog_broker_dispatcher_tick_failed");
      }
    };
    this.timer = setInterval(() => void tick(), env.CATALOG_BROKER_POLL_INTERVAL_MS);
    void tick();
    catalogLogger.info(this.getStatus(), "catalog_broker_dispatcher_started");
    return this.getStatus();
  }

  async dispatchOnce(): Promise<number> {
    if (!env.CATALOG_BROKER_DISPATCHER_ENABLED || !this.publisher || this.stopping || this.activeDispatch) return 0;
    const dispatch = this.runDispatch(this.publisher);
    this.activeDispatch = dispatch;
    try {
      return await dispatch;
    } finally {
      if (this.activeDispatch === dispatch) this.activeDispatch = null;
    }
  }

  private async runDispatch(publisher: CatalogEventPublisherPort): Promise<number> {
    this.running = true;
    try {
      const events = await this.outbox.claimBrokerEvents({
        workerId: this.workerId,
        limit: env.CATALOG_BROKER_BATCH_SIZE,
        claimTtlMs: env.CATALOG_BROKER_CLAIM_TTL_MS,
      });
      for (const event of events) {
        try {
          if (event.eventType !== "catalog.product.changed") {
            throw new Error(`Unsupported catalog broker event type: ${event.eventType}`);
          }
          await publisher.publish(event);
          await this.outbox.markBrokerDispatched(event.deliveryId);
        } catch (error) {
          await this.outbox.markBrokerFailed(event.deliveryId, catalogErrorMessage(error), retryDelayMs(event.attempts));
        }
      }
      return events.length;
    } finally {
      this.running = false;
    }
  }

  async stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    const stopping = this.stopDispatcher();
    this.stopPromise = stopping;
    try {
      await stopping;
    } finally {
      if (this.stopPromise === stopping) this.stopPromise = null;
    }
  }

  private async stopDispatcher(): Promise<void> {
    this.stopping = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    const activeDispatch = this.activeDispatch;
    if (activeDispatch) {
      try {
        await activeDispatch;
      } catch {
        // The tick reports dispatch errors; shutdown must still close its adapter.
      }
    }
    await this.publisher?.close();
    catalogLogger.info(this.getStatus(), "catalog_broker_dispatcher_stopped");
  }
}
