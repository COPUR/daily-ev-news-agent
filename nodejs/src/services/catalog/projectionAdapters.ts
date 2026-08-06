import { Client } from "@elastic/elasticsearch";
import { createClient, type RedisClientType } from "redis";
import { env } from "../../config/env.js";
import { catalogLogger } from "./observability.js";
import type { CatalogProductCachePort, CatalogProjectionPort } from "./ports.js";
import type { CatalogProductView } from "./types.js";

class RedisCatalogCacheProjection implements CatalogProjectionPort, CatalogProductCachePort {
  private readonly client: RedisClientType;
  private connecting: Promise<void> | null = null;

  constructor(
    private readonly keyPrefix: string,
    private readonly ttlSeconds: number,
    url: string,
  ) {
    this.client = createClient({
      url,
      disableOfflineQueue: true,
      socket: {
        connectTimeout: env.CATALOG_REDIS_CONNECT_TIMEOUT_MS,
        reconnectStrategy: (retries) => Math.min(1_000, 50 * (2 ** Math.min(retries, 4))),
      },
    });
    this.client.on("error", (error) => {
      catalogLogger.warn({ error: error.message }, "catalog_redis_cache_error");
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
    if (this.client.isOpen) await this.client.quit();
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
  if (env.CATALOG_REDIS_URL) {
    const redisCache = new RedisCatalogCacheProjection(
      env.CATALOG_REDIS_KEY_PREFIX,
      env.CATALOG_REDIS_CACHE_TTL_SECONDS,
      env.CATALOG_REDIS_URL,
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
