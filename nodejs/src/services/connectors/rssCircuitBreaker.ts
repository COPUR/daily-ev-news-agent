import crypto from "node:crypto";

export const RSS_CIRCUIT_BREAKER_TRIPPED_REASON = "RSS_CIRCUIT_BREAKER_TRIPPED" as const;
export const RSS_CIRCUIT_BREAKER_EVENT_TYPE = "news.source.circuit_breaker_tripped.v1" as const;

export const RSS_CIRCUIT_BREAKER_DEFAULTS = {
  failureThreshold: 3,
  maxIsolationRecords: 500,
  maxOutboxEvents: 256,
} as const;

export type RssFeedItem = {
  title: string;
  link: string;
  [key: string]: unknown;
};

export type RssFeedFetchResponse = {
  statusCode: number;
  items: RssFeedItem[];
};

export type TrippedFeedEndpointRecord = {
  id: string;
  sourceId: string;
  endpointUrl: string;
  consecutive5xxCount: number;
  lastStatusCode: number;
  reason: typeof RSS_CIRCUIT_BREAKER_TRIPPED_REASON;
  trippedAt: string;
};

export type RssCircuitBreakerOutboxEvent = {
  specversion: "1.0";
  id: string;
  source: "/den/services/connectors/rss-circuit-breaker";
  type: typeof RSS_CIRCUIT_BREAKER_EVENT_TYPE;
  subject: string;
  time: string;
  datacontenttype: "application/json";
  data: Record<string, unknown>;
};

export interface RssFeedIsolationPort {
  saveTrippedEndpoint(record: TrippedFeedEndpointRecord): Promise<void>;
  isEndpointTripped(endpointUrl: string): Promise<boolean>;
  listTrippedEndpoints(): Promise<TrippedFeedEndpointRecord[]>;
}

export interface RssCircuitBreakerOutboxPort {
  append(event: RssCircuitBreakerOutboxEvent): Promise<void>;
}

export type RssCircuitIngestionInput = {
  sourceId: string;
  primaryUrl: string;
  backupUrls: string[];
  fetchFeed: (url: string) => Promise<RssFeedFetchResponse>;
};

export type RssCircuitIngestionResult = {
  sourceId: string;
  usedFeedUrl: string;
  statusCode: number;
  items: RssFeedItem[];
  routedToBackup: boolean;
  circuitTripped: boolean;
  consecutive5xxCount: number;
};

export function parseRssCircuitBreakerThreshold(
  override?: number,
  envSource: Record<string, string | undefined> = process.env,
): number {
  if (typeof override === "number" && Number.isInteger(override) && override >= 1) {
    return override;
  }
  const parsed = Number(envSource.RSS_CIRCUIT_BREAKER_THRESHOLD);
  if (Number.isInteger(parsed) && parsed >= 1) {
    return parsed;
  }
  return RSS_CIRCUIT_BREAKER_DEFAULTS.failureThreshold;
}

export function createInMemoryRssCircuitBreakerPorts() {
  const isolated: TrippedFeedEndpointRecord[] = [];
  const isolatedSet = new Set<string>();
  const events: RssCircuitBreakerOutboxEvent[] = [];

  const isolation: RssFeedIsolationPort = {
    async saveTrippedEndpoint(record) {
      if (isolated.length >= RSS_CIRCUIT_BREAKER_DEFAULTS.maxIsolationRecords) {
        const removed = isolated.shift();
        if (removed && !isolated.some((entry) => entry.endpointUrl === removed.endpointUrl)) {
          isolatedSet.delete(removed.endpointUrl);
        }
      }
      isolated.push(structuredClone(record));
      isolatedSet.add(record.endpointUrl);
    },
    async isEndpointTripped(endpointUrl) {
      return isolatedSet.has(endpointUrl);
    },
    async listTrippedEndpoints() {
      return isolated.map((r) => structuredClone(r));
    },
  };

  const outbox: RssCircuitBreakerOutboxPort = {
    async append(event) {
      if (events.length >= RSS_CIRCUIT_BREAKER_DEFAULTS.maxOutboxEvents) {
        events.shift();
      }
      events.push(structuredClone(event));
    },
  };

  return {
    isolation,
    outbox,
    outboxEvents: () => events.map((e) => structuredClone(e)),
  };
}

function isHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export class RssFeedCircuitBreaker {
  private readonly failureThreshold: number;
  private readonly consecutive5xxByEndpoint = new Map<string, number>();

  constructor(
    private readonly isolation: RssFeedIsolationPort,
    private readonly outbox: RssCircuitBreakerOutboxPort,
    private readonly options: {
      failureThreshold?: number;
      now?: () => Date;
      envSource?: Record<string, string | undefined>;
    } = {},
  ) {
    this.failureThreshold = parseRssCircuitBreakerThreshold(
      options.failureThreshold,
      options.envSource,
    );
  }

  private currentDate(): Date {
    return this.options.now ? this.options.now() : new Date();
  }

  private async tryBackupFeeds(
    input: RssCircuitIngestionInput,
    sourceId: string,
    primaryUrl: string,
    consecutive5xxCount: number,
  ): Promise<RssCircuitIngestionResult> {
    const seen = new Set<string>([primaryUrl]);
    for (const rawBackupUrl of input.backupUrls) {
      const backupUrl = String(rawBackupUrl ?? "").trim();
      if (!backupUrl || seen.has(backupUrl) || !isHttpUrl(backupUrl)) {
        continue;
      }
      seen.add(backupUrl);
      try {
        const res = await input.fetchFeed(backupUrl);
        if (res.statusCode >= 200 && res.statusCode < 300) {
          return {
            sourceId,
            usedFeedUrl: backupUrl,
            statusCode: res.statusCode,
            items: res.items,
            routedToBackup: true,
            circuitTripped: true,
            consecutive5xxCount,
          };
        }
      } catch {
        continue;
      }
    }
    return {
      sourceId,
      usedFeedUrl: primaryUrl,
      statusCode: 503,
      items: [],
      routedToBackup: false,
      circuitTripped: true,
      consecutive5xxCount,
    };
  }

  async ingestWithFailover(input: RssCircuitIngestionInput): Promise<RssCircuitIngestionResult> {
    const sourceId = String(input.sourceId ?? "").trim();
    if (!sourceId) {
      throw new Error("sourceId must be a non-empty string.");
    }
    const primaryUrl = String(input.primaryUrl ?? "").trim();
    if (!primaryUrl || !isHttpUrl(primaryUrl)) {
      throw new Error("primaryUrl must be a valid HTTP or HTTPS URL.");
    }

    const alreadyTripped = await this.isolation.isEndpointTripped(primaryUrl);
    if (alreadyTripped) {
      const count = this.consecutive5xxByEndpoint.get(primaryUrl) ?? this.failureThreshold;
      return this.tryBackupFeeds(input, sourceId, primaryUrl, count);
    }

    const primaryRes = await input.fetchFeed(primaryUrl);
    if (primaryRes.statusCode >= 500 && primaryRes.statusCode <= 599) {
      const nextCount = (this.consecutive5xxByEndpoint.get(primaryUrl) ?? 0) + 1;
      this.consecutive5xxByEndpoint.set(primaryUrl, nextCount);

      if (nextCount >= this.failureThreshold) {
        const now = this.currentDate();
        const record: TrippedFeedEndpointRecord = {
          id: crypto.randomUUID(),
          sourceId,
          endpointUrl: primaryUrl,
          consecutive5xxCount: nextCount,
          lastStatusCode: primaryRes.statusCode,
          reason: RSS_CIRCUIT_BREAKER_TRIPPED_REASON,
          trippedAt: now.toISOString(),
        };
        await this.isolation.saveTrippedEndpoint(record);
        await this.outbox.append({
          specversion: "1.0",
          id: crypto.randomUUID(),
          source: "/den/services/connectors/rss-circuit-breaker",
          type: RSS_CIRCUIT_BREAKER_EVENT_TYPE,
          subject: `${sourceId}:${primaryUrl}`,
          time: now.toISOString(),
          datacontenttype: "application/json",
          data: {
            sourceId,
            endpointUrl: primaryUrl,
            consecutive5xxCount: nextCount,
            lastStatusCode: primaryRes.statusCode,
            reason: RSS_CIRCUIT_BREAKER_TRIPPED_REASON,
            backupFeedsAvailable: input.backupUrls.length,
          },
        });
        return this.tryBackupFeeds(input, sourceId, primaryUrl, nextCount);
      }

      return {
        sourceId,
        usedFeedUrl: primaryUrl,
        statusCode: primaryRes.statusCode,
        items: [],
        routedToBackup: false,
        circuitTripped: false,
        consecutive5xxCount: nextCount,
      };
    }

    this.consecutive5xxByEndpoint.set(primaryUrl, 0);

    return {
      sourceId,
      usedFeedUrl: primaryUrl,
      statusCode: primaryRes.statusCode,
      items: primaryRes.items,
      routedToBackup: false,
      circuitTripped: false,
      consecutive5xxCount: 0,
    };
  }
}
