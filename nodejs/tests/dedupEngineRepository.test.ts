import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DedupEngineNoSqlRepository } from "../src/services/dedupEngine/repository.js";
import type { Candidate, Cluster } from "../src/services/dedupEngine/domain.js";

const tempDirs: string[] = [];

function createRepository() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dedup-engine-repo-"));
  tempDirs.push(dir);
  return new DedupEngineNoSqlRepository(path.join(dir, "dedup_engine.json"));
}

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("dedup engine repository", () => {
  it("persists run, candidates, clusters, members, and events in normalized collections", () => {
    const repo = createRepository();

    const candidates: Candidate[] = [
      {
        id: 11,
        normalizedUrl: "https://example.com/a",
        title: "A",
        content: "content-a",
        publishedAt: new Date("2026-02-26T00:00:00.000Z"),
        simhash: 12n,
        embedding: [0.1, 0.2],
      },
      {
        id: 12,
        normalizedUrl: "https://example.com/a",
        title: "A duplicate",
        content: "content-a2",
        publishedAt: new Date("2026-02-26T00:05:00.000Z"),
        simhash: 13n,
        embedding: [0.2, 0.1],
      },
    ];
    const clusters: Cluster[] = [
      {
        primaryId: 11,
        members: [11, 12],
        reasons: ["url", "title"],
      },
    ];

    const run = repo.persistRun({
      summary: {
        runId: "dedup_test_run_1",
        status: "success",
        trigger: "pipeline",
        days: 3,
        cutoffIso: "2026-02-23T00:00:00.000Z",
        startedAt: "2026-02-26T00:00:00.000Z",
        finishedAt: "2026-02-26T00:00:01.000Z",
        candidateCount: 2,
        clusterCount: 1,
        duplicatesCount: 1,
        error: null,
      },
      candidates,
      clusters,
      events: [
        {
          id: "evt_1",
          topic: "dedup.run.completed",
          payload: { runId: "dedup_test_run_1" },
          publishedAt: "2026-02-26T00:00:01.000Z",
        },
      ],
    });

    expect(run.runId).toBe("dedup_test_run_1");

    const latest = repo.getLatestRun();
    expect(latest?.runId).toBe("dedup_test_run_1");

    const stats = repo.getStats();
    expect(stats.runCount).toBe(1);
    expect(stats.candidateFingerprintCount).toBe(2);
    expect(stats.clusterCount).toBe(1);
    expect(stats.clusterMemberCount).toBe(2);
    expect(stats.eventCount).toBe(1);
  });

  it("exposes schema descriptor for 3NF-inspired collections", () => {
    const repo = createRepository();
    const schema = repo.getSchemaDescriptor();
    expect(schema.schemaName).toBe("dedup_engine/v1");
    expect(schema.normalizationModel).toBe("3NF-inspired");
    expect(schema.collections.map((item) => item.name)).toEqual([
      "runRegistry",
      "candidateFingerprints",
      "clusters",
      "clusterMembers",
      "events",
    ]);
    expect(repo.getStoragePath()).toContain("dedup_engine.json");
  });

  it("handles malformed store payload and validates runId", () => {
    const repo = createRepository();
    const storePath = repo.getStoragePath();
    fs.writeFileSync(storePath, "{not-json", "utf-8");
    const stats = repo.getStats();
    expect(stats.runCount).toBe(0);

    fs.writeFileSync(storePath, JSON.stringify({ createdAt: "2026-02-26T00:00:00.000Z" }), "utf-8");
    const statsWithPartial = repo.getStats();
    expect(statsWithPartial.runCount).toBe(0);
    expect(repo.getLatestRun()).toBeNull();

    fs.writeFileSync(storePath, "null", "utf-8");
    const statsWithNullStore = repo.getStats();
    expect(statsWithNullStore.runCount).toBe(0);

    expect(() =>
      repo.persistRun({
        summary: {
          runId: "   ",
          status: "success",
          trigger: "manual",
          days: 1,
          cutoffIso: "2026-02-25T00:00:00.000Z",
          startedAt: "2026-02-26T00:00:00.000Z",
          finishedAt: "2026-02-26T00:00:01.000Z",
          candidateCount: 0,
          clusterCount: 0,
          duplicatesCount: 0,
          error: null,
        },
        candidates: [],
        clusters: [],
        events: [],
      }),
    ).toThrow(/runId is required/i);
  });

  it("returns latest run by finishedAt ordering with fallback to createdAt", () => {
    const repo = createRepository();
    repo.persistRun({
      summary: {
        runId: "run_old",
        status: "success",
        trigger: "manual",
        days: 1,
        cutoffIso: "2026-02-24T00:00:00.000Z",
        startedAt: "2026-02-26T00:00:00.000Z",
        finishedAt: "2026-02-26T00:00:02.000Z",
        candidateCount: 0,
        clusterCount: 0,
        duplicatesCount: 0,
        error: null,
      },
      candidates: [],
      clusters: [],
      events: [],
    });
    repo.persistRun({
      summary: {
        runId: "run_new",
        status: "success",
        trigger: "manual",
        days: 1,
        cutoffIso: "2026-02-25T00:00:00.000Z",
        startedAt: "2026-02-26T00:00:01.000Z",
        finishedAt: "2026-02-26T00:00:03.000Z",
        candidateCount: 0,
        clusterCount: 0,
        duplicatesCount: 0,
        error: null,
      },
      candidates: [],
      clusters: [],
      events: [],
    });

    expect(repo.getLatestRun()?.runId).toBe("run_new");
  });

  it("generates fallback event identifiers and timestamps when omitted", () => {
    const repo = createRepository();
    const storePath = repo.getStoragePath();

    repo.persistRun({
      summary: {
        runId: "run_event_fallback",
        status: "success",
        trigger: "manual",
        days: 1,
        cutoffIso: "2026-02-25T00:00:00.000Z",
        startedAt: "2026-02-26T00:00:00.000Z",
        finishedAt: "2026-02-26T00:00:03.000Z",
        candidateCount: 0,
        clusterCount: 0,
        duplicatesCount: 0,
        error: null,
      },
      candidates: [],
      clusters: [],
      events: [
        {
          topic: "dedup.run.completed",
          payload: { ok: true },
        },
      ],
    });

    const db = JSON.parse(fs.readFileSync(storePath, "utf-8"));
    const event = db?.collections?.events?.[0];
    expect(String(event?.id || "")).toContain("run_event_fallback_event_");
    expect(String(event?.occurredAt || "").length).toBeGreaterThan(0);
    expect(event?.publishedAt).toBe(event?.occurredAt);
  });
});
