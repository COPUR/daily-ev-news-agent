import { Client } from "@elastic/elasticsearch";
import { createClient, createSentinel, type RedisClientType, type RedisSentinelType } from "redis";
import { env } from "../../config/env.js";
import { catalogLogger } from "./observability.js";
import type { CatalogProductCachePort, CatalogProjectionPort } from "./ports.js";
import type { CatalogProductView } from "./types.js";

type CatalogRedisClient = Pick<RedisClientType, "isOpen" | "isReady" | "connect" | "get" | "set" | "del" | "on">;

export type RedisSentinelNode = {
  host: string;
  port: number;
};

export function parseRedisSentinelNodes(csv: string): RedisSentinelNode[] {
  const values = csv.split(",").map((value) => value.trim()).filter(Boolean);
  if (values.length > 16) throw new Error("CATALOG_REDIS_SENTINEL_NODES_CSV accepts at most 16 nodes.");

  const seen = new Set<string>();
  const nodes: RedisSentinelNode[] = [];
  for (const value of values) {
    const match = /^([A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?):([0-9]{1,5})$/.exec(value);
    if (!match) throw new Error(`Invalid Redis Sentinel node: ${value}`);
    const port = Number(match[2]);
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      throw new Error(`Invalid Redis Sentinel port: ${value}`);
    }
    const key = `${match[1].toLowerCase()}:${port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    nodes.push({ host: match[1], port });
  }
  return nodes;
}

class RedisCatalogCacheProjection implements CatalogProjectionPort, CatalogProductCachePort {
  private readonly client: CatalogRedisClient;
  private readonly closeClient: () => Promise<void>;
  private connecting: Promise<void> | null = null;

  constructor(
    private readonly keyPrefix: string,
    private readonly ttlSeconds: number,
    connection: { url: string } | { sentinelNodes: RedisSentinelNode[]; sentinelMasterName: string },
  ) {
    const socket = {
      connectTimeout: env.CATALOG_REDIS_CONNECT_TIMEOUT_MS,
      reconnectStrategy: (retries: number) => Math.min(1_000, 50 * (2 ** Math.min(retries, 4))),
    };
    if ("sentinelNodes" in connection) {
      const sentinel = createSentinel({
        name: connection.sentinelMasterName,
        sentinelRootNodes: connection.sentinelNodes,
        masterPoolSize: 2,
        replicaPoolSize: 0,
        scanInterval: 5_000,
        passthroughClientErrorEvents: true,
        nodeClientOptions: { disableOfflineQueue: true, socket },
        sentinelClientOptions: { disableOfflineQueue: true, socket },
      });
      this.client = sentinel as unknown as CatalogRedisClient;
      this.closeClient = () => (sentinel as RedisSentinelType).close();
    } else {
      const client = createClient({ url: connection.url, disableOfflineQueue: true, socket });
      this.client = client as CatalogRedisClient;
      this.closeClient = () => client.quit().then(() => undefined);
    }
    this.client.on("error", (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      catalogLogger.warn({ error: message }, "catalog_redis_cache_error");
    });
  }

  private productKey(productId: string): string {
    return `${this.keyPrefix}:product:${productId}`;
  }

  private async ensureConnected(): Promise<void> {
    if (this.client.isReady) return;
    if (this.connecting) return this.connecting;
    if (this.client.isOpen) throw new Error("Redis connection is not ready.");
    const connecting = this.client.connect().then(() => undefined).finally(() => {
      this.connecting = null;
    });
    this.connecting = connecting;
    return connecting;
  }

  async getProduct(productId: string): Promise<CatalogProductView | null> {
    await this.ensureConnected();
    const raw = await this.client.get(this.productKey(productId));
    if (!raw) return null;
    try {
      const product = JSON.parse(raw) as CatalogProductView;
      if (product?.id !== productId || typeof product.version !== "number" || !Array.isArray(product.inventory)) {
        await this.client.del(this.productKey(productId));
        return null;
      }
      return product;
    } catch {
      await this.client.del(this.productKey(productId));
      return null;
    }
  }

  async cacheProduct(product: CatalogProductView): Promise<void> {
    await this.ensureConnected();
    await this.client.set(this.productKey(product.id), JSON.stringify(product), { EX: this.ttlSeconds });
  }

  async projectProduct(product: CatalogProductView): Promise<void> {
    await this.ensureConnected();
    await this.client.del(this.productKey(product.id));
  }

  async close(): Promise<void> {
    if (this.client.isOpen) await this.closeClient();
  }
}

class ElasticsearchCatalogProjection implements CatalogProjectionPort {
  private readonly client: Client;

  constructor(private readonly index: string, node: string) {
    this.client = new Client({ node });
  }

  async projectProduct(product: CatalogProductView): Promise<void> {
    await this.client.index({
      index: this.index,
      id: product.id,
      document: {
        productId: product.id,
        vendorCode: product.vendorCode,
        sku: product.sku,
        categoryCode: product.categoryCode,
        name: product.name,
        description: product.description,
        priceCents: product.priceCents,
        version: product.version,
        inventory: product.inventory,
        updatedAt: product.updatedAt,
      },
      version: product.version,
      version_type: "external_gte",
    });
  }

  async close(): Promise<void> {
    await this.client.close();
  }
}

class CompositeCatalogProjection implements CatalogProjectionPort {
  constructor(private readonly delegates: CatalogProjectionPort[]) {}

  async projectProduct(product: CatalogProductView): Promise<void> {
    for (const delegate of this.delegates) {
      await delegate.projectProduct(product);
    }
  }

  async close(): Promise<void> {
    await Promise.all(this.delegates.map((delegate) => delegate.close()));
  }
}

export type CatalogProjectionRuntime = {
  projection: CatalogProjectionPort | null;
  cache: CatalogProductCachePort | null;
};

export function createCatalogProjectionRuntime(): CatalogProjectionRuntime {
  const delegates: CatalogProjectionPort[] = [];
  let cache: CatalogProductCachePort | null = null;
  const sentinelNodes = parseRedisSentinelNodes(env.CATALOG_REDIS_SENTINEL_NODES_CSV);
  const redisConnection = sentinelNodes.length
    ? { sentinelNodes, sentinelMasterName: env.CATALOG_REDIS_SENTINEL_MASTER_NAME }
    : env.CATALOG_REDIS_URL
      ? { url: env.CATALOG_REDIS_URL }
      : null;
  if (redisConnection) {
    const redisCache = new RedisCatalogCacheProjection(
      env.CATALOG_REDIS_KEY_PREFIX,
      env.CATALOG_REDIS_CACHE_TTL_SECONDS,
      redisConnection,
    );
    cache = redisCache;
    delegates.push(redisCache);
  }
  if (env.CATALOG_ELASTICSEARCH_NODE) {
    delegates.push(new ElasticsearchCatalogProjection(env.CATALOG_ELASTICSEARCH_INDEX, env.CATALOG_ELASTICSEARCH_NODE));
  }
  return {
    projection: delegates.length ? new CompositeCatalogProjection(delegates) : null,
    cache,
  };
}
