import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { DedupArticleGateway } from "../src/services/dedupEngine/ports.js";
import { DedupEngineNoSqlRepository } from "../src/services/dedupEngine/repository.js";
import { DedupEngineService } from "../src/services/dedupEngine/service.js";

const tempDirs: string[] = [];

function createRepository() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dedup-engine-service-"));
  tempDirs.push(dir);
  return new DedupEngineNoSqlRepository(path.join(dir, "dedup_engine.json"));
}

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("dedup engine service", () => {
  it("runs dedup flow and persists successful run summary", async () => {
    const gateway: DedupArticleGateway = {
      listRawArticlesSince: vi.fn(async () => [
        {
          id: 101,
          normalizedUrl: "https://example.com/a",
          title: "A",
          content: "tesla battery line expansion",
          publishedAt: new Date("2026-02-26T00:00:00.000Z"),
        },
        {
          id: 102,
          normalizedUrl: "https://example.com/a",
          title: "A duplicated",
          content: "tesla battery expansion details",
          publishedAt: new Date("2026-02-26T00:10:00.000Z"),
        },
      ]),
      persistClusters: vi.fn(async () => ({ duplicatesCount: 1 })),
    };

    const repository = createRepository();
    const service = new DedupEngineService(gateway, repository);
    expect(service.getLatestRun()).toBeNull();
    expect(service.getStats().runCount).toBe(0);
    expect(service.getSchemaDescriptor().schemaName).toBe("dedup_engine/v1");
    const seenTopics: string[] = [];
    const unsubscribe = service.onEvent("dedup.run.completed", (event) => {
      seenTopics.push(event.topic);
    });

    const run = await service.runRecent(3, { trigger: "pipeline" });
    unsubscribe();

    expect(run.status).toBe("success");
    expect(run.duplicatesCount).toBe(1);
    expect(run.candidateCount).toBe(2);
    expect(run.clusterCount).toBeGreaterThanOrEqual(1);
    expect(seenTopics).toEqual(["dedup.run.completed"]);
    expect(repository.getLatestRun()?.runId).toBe(run.runId);
    expect(vi.mocked(gateway.listRawArticlesSince)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(gateway.persistClusters)).toHaveBeenCalledTimes(1);
  });

  it("persists failed run when gateway throws", async () => {
    const gateway: DedupArticleGateway = {
      listRawArticlesSince: vi.fn(async () => {
        throw new Error("db unavailable");
      }),
      persistClusters: vi.fn(async () => ({ duplicatesCount: 0 })),
    };
    const repository = createRepository();
    const service = new DedupEngineService(gateway, repository);
    const seenFailed: string[] = [];
    const stopFailed = service.onEvent("dedup.run.failed", (event) => {
      seenFailed.push(String(event.payload?.error || ""));
    });

    await expect(service.runRecent(2, { trigger: "api" })).rejects.toThrow(/db unavailable/i);
    stopFailed();
    expect(seenFailed.some((item) => item.includes("db unavailable"))).toBe(true);
    const latest = repository.getLatestRun();
    expect(latest?.status).toBe("failed");
    expect(String(latest?.error || "")).toContain("db unavailable");
  });

  it("normalizes day/trigger inputs and still succeeds", async () => {
    const gateway: DedupArticleGateway = {
      listRawArticlesSince: vi.fn(async () => []),
      persistClusters: vi.fn(async () => ({ duplicatesCount: 0 })),
    };
    const repository = createRepository();
    const service = new DedupEngineService(gateway, repository);

    const run = await service.runRecent(Number.NaN, {
      // intentionally omitted known trigger value to use fallback branch
      trigger: "manual",
    });

    expect(run.status).toBe("success");
    expect(run.days).toBe(3);
    expect(run.trigger).toBe("manual");
    expect(run.candidateCount).toBe(0);
    expect(run.clusterCount).toBe(0);
  });

  it("uses default manual trigger when options are omitted", async () => {
    const gateway: DedupArticleGateway = {
      listRawArticlesSince: vi.fn(async () => []),
      persistClusters: vi.fn(async () => ({ duplicatesCount: 0 })),
    };
    const repository = createRepository();
    const service = new DedupEngineService(gateway, repository);

    const run = await service.runRecent(100);
    expect(run.trigger).toBe("manual");
    expect(run.days).toBe(30);
  });

  it("normalizes non-Error throw values into failure summary", async () => {
    const gateway: DedupArticleGateway = {
      listRawArticlesSince: vi.fn(async () => {
        throw "transient-string-error";
      }),
      persistClusters: vi.fn(async () => ({ duplicatesCount: 0 })),
    };
    const repository = createRepository();
    const service = new DedupEngineService(gateway, repository);

    await expect(service.runRecent(2, { trigger: "manual" })).rejects.toThrow(/transient-string-error/i);
    const latest = repository.getLatestRun();
    expect(latest?.status).toBe("failed");
    expect(String(latest?.error || "")).toContain("transient-string-error");
  });
});
