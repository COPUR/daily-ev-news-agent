import type { ClientSession } from "mongoose";
import { withMongoTransaction } from "./connection.js";
import { EventOutboxModel, ShortsPublishReceiptModel } from "./models.js";
import type {
  ShortsChannelModePort,
  ShortsOutboxPort,
  ShortsPublishIdempotencyPort,
  ShortsPublishPersistenceContext,
} from "../../services/shortsPublishing/ports.js";
import type {
  CloudEventsOutboxRecord,
  ShortsPlatformPublishResult,
  ShortsPublishResult,
} from "../../services/shortsPublishing/types.js";

type LeanQuery<T> = {
  session?: (session: ClientSession) => LeanQuery<T>;
  lean: () => Promise<T | null>;
};

export interface ShortsPublishReceiptModelPort {
  findOne(filter: { idempotencyKey: string }): LeanQuery<{
    shortId: string;
    dryRun: boolean;
    results: ShortsPlatformPublishResult[];
    outboxEvent: CloudEventsOutboxRecord;
  }>;
  create(
    docs: Array<{
      idempotencyKey: string;
      shortId: string;
      dryRun: boolean;
      results: ShortsPlatformPublishResult[];
      outboxEvent: CloudEventsOutboxRecord;
    }>,
    options?: { session?: ClientSession },
  ): Promise<unknown>;
}

export interface ShortsEventOutboxModelPort {
  create(
    docs: Array<{
      eventId: string;
      idempotencyKey: string;
      topic: string;
      key: string;
      aggregateId: string;
      correlationId: string;
      schemaVersion: number;
      aggregateVersion: number | null;
      version: number;
      offset: number;
      occurredAt: Date;
      publishedAt: Date;
      payload: Record<string, unknown>;
      source: string;
      maxAttempts: number;
      status: "pending";
    }>,
    options?: { session?: ClientSession },
  ): Promise<unknown>;
}

/** MongoDB-backed idempotency store for `ShortsPublishingService` using `shorts_publish_receipts`. */
export class MongoShortsPublishIdempotencyStore implements ShortsPublishIdempotencyPort {
  constructor(private readonly model: ShortsPublishReceiptModelPort = ShortsPublishReceiptModel as never) {}

  async findByIdempotencyKey(
    key: string,
    ctx?: ShortsPublishPersistenceContext,
  ): Promise<ShortsPublishResult | null> {
    let query = this.model.findOne({ idempotencyKey: key });
    if (ctx?.session && typeof query.session === "function") {
      query = query.session(ctx.session as ClientSession);
    }
    const existing = await query.lean();
    if (!existing) return null;
    return {
      shortId: existing.shortId,
      dryRun: Boolean(existing.dryRun),
      deduplicated: false,
      results: existing.results,
      outboxEvent: existing.outboxEvent,
    };
  }

  async save(
    key: string,
    result: ShortsPublishResult,
    ctx?: ShortsPublishPersistenceContext,
  ): Promise<void> {
    const options = ctx?.session ? { session: ctx.session as ClientSession } : undefined;
    await this.model.create(
      [
        {
          idempotencyKey: key,
          shortId: result.shortId,
          dryRun: result.dryRun,
          results: result.results,
          outboxEvent: result.outboxEvent,
        },
      ],
      options,
    );
  }
}

/** MongoDB-backed transactional CloudEvents outbox store for `den.shorts.dispatched.v1`. */
export class MongoShortsOutboxStore implements ShortsOutboxPort {
  constructor(private readonly model: ShortsEventOutboxModelPort = EventOutboxModel as never) {}

  async enqueue(event: CloudEventsOutboxRecord, ctx?: ShortsPublishPersistenceContext): Promise<void> {
    const options = ctx?.session ? { session: ctx.session as ClientSession } : undefined;
    await this.model.create(
      [
        {
          eventId: event.eventId,
          idempotencyKey: event.idempotencyKey,
          topic: event.topic,
          key: event.key,
          aggregateId: event.aggregateId,
          correlationId: event.correlationId,
          schemaVersion: event.schemaVersion,
          aggregateVersion: event.aggregateVersion,
          version: event.version,
          offset: event.offset,
          occurredAt: new Date(event.occurredAt),
          publishedAt: new Date(event.publishedAt),
          payload: {
            ...event.payload,
            headers: event.headers,
          },
          source: event.headers.ce_source,
          maxAttempts: 5,
          status: "pending",
        },
      ],
      options,
    );
  }
}

/** Builds transactional MongoDB persistence dependencies for `ShortsPublishingService`. */
export function createMongoShortsPublishingDeps(args: {
  channelModes: ShortsChannelModePort;
  idempotency?: ShortsPublishIdempotencyPort;
  outbox?: ShortsOutboxPort;
  runInTransaction?: <T>(work: (ctx: ShortsPublishPersistenceContext) => Promise<T>) => Promise<T>;
  now?: () => Date;
}) {
  return {
    channelModes: args.channelModes,
    idempotency: args.idempotency ?? new MongoShortsPublishIdempotencyStore(),
    outbox: args.outbox ?? new MongoShortsOutboxStore(),
    runInTransaction:
      args.runInTransaction ??
      (<T>(work: (ctx: ShortsPublishPersistenceContext) => Promise<T>) =>
        withMongoTransaction((session) => work({ session }))),
    now: args.now,
  };
}
