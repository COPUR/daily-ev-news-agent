import crypto from "node:crypto";

export const RSS_RATE_LIMIT_STATUS_THROTTLED = "THROTTLED" as const;
export const RSS_RATE_LIMIT_EVENT_TYPE = "news.source.rate_limit_throttled.v1" as const;

export const RSS_RATE_LIMIT_DEFAULTS = {
  defaultBackoffSeconds: 60,
  maxBackoffSeconds: 3600,
  maxOutboxEvents: 256,
} as const;

export type RssRateLimitFeedItem = {
  title: string;
  link: string;
  [key: string]: unknown;
};

export type RssRateLimitFetchResponse = {
  statusCode: number;
  retryAfter?: string | number | null;
  items: RssRateLimitFeedItem[];
};

export type HostBackoffRecord = {
  host: string;
  sourceId: string;
  status: typeof RSS_RATE_LIMIT_STATUS_THROTTLED;
  backoffSeconds: number;
  throttledAt: string;
  expiresAt: string;
};

export type RssRateLimitOutboxEvent = {
  specversion: "1.0";
  id: string;
  source: "/den/services/connectors/rss-rate-limit-backoff";
  type: typeof RSS_RATE_LIMIT_EVENT_TYPE;
  subject: string;
  time: string;
  datacontenttype: "application/json";
  data: Record<string, unknown>;
};

export interface RssRateLimitStorePort {
  saveHostBackoff(record: HostBackoffRecord): Promise<void>;
  getHostBackoff(host: string): Promise<HostBackoffRecord | null>;
  clearHostBackoff(host: string): Promise<void>;
}

export interface RssRateLimitOutboxPort {
  append(event: RssRateLimitOutboxEvent): Promise<void>;
}

export type RssRateLimitFetchInput = {
  sourceId: string;
  feedUrl: string;
  fetchFeed: (url: string) => Promise<RssRateLimitFetchResponse>;
};

export type RssRateLimitFetchResult = {
  sourceId: string;
  host: string;
  statusCode: number;
  items: RssRateLimitFeedItem[];
  throttled: boolean;
  paused: boolean;
  expiresAt: string | null;
};

export function calculateBackoffWindowSeconds(
  retryAfter: string | number | null | undefined,
  now: Date,
  envSource: Record<string, string | undefined> = process.env,
): number {
  const defaultSec =
    Number.isFinite(Number(envSource.RSS_RATE_LIMIT_DEFAULT_BACKOFF_SEC)) &&
    Number(envSource.RSS_RATE_LIMIT_DEFAULT_BACKOFF_SEC) >= 1
      ? Math.floor(Number(envSource.RSS_RATE_LIMIT_DEFAULT_BACKOFF_SEC))
      : RSS_RATE_LIMIT_DEFAULTS.defaultBackoffSeconds;

  const maxSec =
    Number.isFinite(Number(envSource.RSS_RATE_LIMIT_MAX_BACKOFF_SEC)) &&
    Number(envSource.RSS_RATE_LIMIT_MAX_BACKOFF_SEC) >= 1
      ? Math.floor(Number(envSource.RSS_RATE_LIMIT_MAX_BACKOFF_SEC))
      : RSS_RATE_LIMIT_DEFAULTS.maxBackoffSeconds;

  let candidate = defaultSec;
  if (typeof retryAfter === "number" && Number.isFinite(retryAfter) && retryAfter > 0) {
    candidate = Math.ceil(retryAfter);
  } else if (typeof retryAfter === "string" && retryAfter.trim().length > 0) {
    const trimmed = retryAfter.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      candidate = Math.ceil(Number(trimmed));
    } else {
      const parsedDateMs = Date.parse(trimmed);
      if (Number.isFinite(parsedDateMs) && parsedDateMs > now.getTime()) {
        candidate = Math.ceil((parsedDateMs - now.getTime()) / 1000);
      }
    }
  }

  return Math.max(1, Math.min(candidate, maxSec));
}

export function createInMemoryRssRateLimitPorts() {
  const records = new Map<string, HostBackoffRecord>();
  const events: RssRateLimitOutboxEvent[] = [];

  const store: RssRateLimitStorePort = {
    async saveHostBackoff(record) {
      records.set(record.host, structuredClone(record));
    },
    async getHostBackoff(host) {
      const found = records.get(host);
      return found ? structuredClone(found) : null;
    },
    async clearHostBackoff(host) {
      records.delete(host);
    },
  };

  const outbox: RssRateLimitOutboxPort = {
    async append(event) {
      if (events.length >= RSS_RATE_LIMIT_DEFAULTS.maxOutboxEvents) {
        events.shift();
      }
      events.push(structuredClone(event));
    },
  };

  return {
    store,
    outbox,
    outboxEvents: () => events.map((e) => structuredClone(e)),
  };
}

export class RssRateLimitBackoffHandler {
  constructor(
    private readonly store: RssRateLimitStorePort,
    private readonly outbox: RssRateLimitOutboxPort,
    private readonly options: {
      now?: () => Date;
      envSource?: Record<string, string | undefined>;
    } = {},
  ) {}

  private currentDate(): Date {
    return this.options.now ? this.options.now() : new Date();
  }

  async fetchWithBackoff(input: RssRateLimitFetchInput): Promise<RssRateLimitFetchResult> {
    const host = new URL(input.feedUrl).hostname.toLowerCase();
    const now = this.currentDate();
    const active = await this.store.getHostBackoff(host);

    if (active) {
      const expiresMs = Date.parse(active.expiresAt);
      if (Number.isFinite(expiresMs) && now.getTime() < expiresMs) {
        return {
          sourceId: input.sourceId,
          host,
          statusCode: 429,
          items: [],
          throttled: true,
          paused: true,
          expiresAt: active.expiresAt,
        };
      }
      await this.store.clearHostBackoff(host);
    }

    const response = await input.fetchFeed(input.feedUrl);
    if (response.statusCode === 429) {
      const backoffSeconds = calculateBackoffWindowSeconds(
        response.retryAfter,
        now,
        this.options.envSource,
      );
      const expiresAt = new Date(now.getTime() + backoffSeconds * 1000).toISOString();
      const record: HostBackoffRecord = {
        host,
        sourceId: input.sourceId,
        status: RSS_RATE_LIMIT_STATUS_THROTTLED,
        backoffSeconds,
        throttledAt: now.toISOString(),
        expiresAt,
      };
      await this.store.saveHostBackoff(record);
      await this.outbox.append({
        specversion: "1.0",
        id: crypto.randomUUID(),
        source: "/den/services/connectors/rss-rate-limit-backoff",
        type: RSS_RATE_LIMIT_EVENT_TYPE,
        subject: `${input.sourceId}:${host}`,
        time: now.toISOString(),
        datacontenttype: "application/json",
        data: {
          sourceId: input.sourceId,
          host,
          status: RSS_RATE_LIMIT_STATUS_THROTTLED,
          backoffSeconds,
          expiresAt,
        },
      });
      return {
        sourceId: input.sourceId,
        host,
        statusCode: 429,
        items: [],
        throttled: true,
        paused: false,
        expiresAt,
      };
    }

    return {
      sourceId: input.sourceId,
      host,
      statusCode: response.statusCode,
      items: response.items,
      throttled: false,
      paused: false,
      expiresAt: null,
    };
  }
}
