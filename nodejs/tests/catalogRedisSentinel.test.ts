import { describe, expect, it } from "vitest";
import { parseRedisSentinelNodes } from "../src/services/catalog/projectionAdapters.js";

describe("catalog Redis Sentinel configuration", () => {
  it("parses and de-duplicates validated sentinel nodes", () => {
    expect(parseRedisSentinelNodes("redis-0.redis:26379, redis-1.redis:26379,REDIS-0.REDIS:26379")).toEqual([
      { host: "redis-0.redis", port: 26379 },
      { host: "redis-1.redis", port: 26379 },
    ]);
  });

  it.each([
    "redis-0.redis",
    "redis://redis-0.redis:26379",
    "redis_0:26379",
    "redis-0.redis:0",
    "redis-0.redis:65536",
  ])("rejects malformed sentinel node %s", (value) => {
    expect(() => parseRedisSentinelNodes(value)).toThrow(/Invalid Redis Sentinel/);
  });

  it("rejects an excessive sentinel node list", () => {
    const value = Array.from({ length: 17 }, (_, index) => `redis-${index}.redis:26379`).join(",");
    expect(() => parseRedisSentinelNodes(value)).toThrow(/at most 16/);
  });
});
