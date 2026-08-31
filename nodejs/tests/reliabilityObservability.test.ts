import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  replicationLagSnapshot,
  wiredTigerCacheUsageRatio,
} from "../src/infrastructure/observability/reliabilityCollector.js";

const repositoryRoot = new URL("../../", import.meta.url);

function repositoryFile(path: string): string {
  return readFileSync(new URL(path, repositoryRoot), "utf8");
}

function alertBlock(manifest: string, alertName: string): string {
  const marker = `        - alert: ${alertName}`;
  const start = manifest.indexOf(marker);
  expect(start, `${alertName} must exist`).toBeGreaterThanOrEqual(0);
  const remaining = manifest.slice(start + marker.length);
  const next = remaining.indexOf("\n        - alert:");
  return next < 0 ? manifest.slice(start) : manifest.slice(start, start + marker.length + next);
}

describe("REL-004 reliability observability", () => {
  it("calculates WiredTiger cache pressure and maximum secondary lag deterministically", () => {
    expect(wiredTigerCacheUsageRatio({
      wiredTiger: { cache: {
        "bytes currently in the cache": 850,
        "maximum bytes configured": 1000,
      } },
    })).toBe(0.85);

    expect(replicationLagSnapshot({ members: [
      { stateStr: "PRIMARY", optimeDate: new Date("2026-08-22T12:00:30.000Z") },
      { stateStr: "SECONDARY", optimeDate: new Date("2026-08-22T12:00:26.000Z") },
      { stateStr: "SECONDARY", optimeDate: new Date("2026-08-22T11:59:59.000Z") },
      { stateStr: "ARBITER", optimeDate: new Date("2026-08-22T10:00:00.000Z") },
    ] })).toEqual({ lagSeconds: 31, secondaries: 2 });
  });

  it("keeps command monitoring low-cardinality and payload-blind", () => {
    const connection = repositoryFile("nodejs/src/infrastructure/mongodb/connection.ts");
    expect(connection).toContain("monitorCommands: true");
    expect(connection).toContain("event.commandName");
    expect(connection).toContain("event.duration");
    expect(connection).not.toMatch(/event\.(?:command|reply|failure)(?:\.|\[)/);
  });

  it("pins tested thresholds, owners, and one actionable runbook target", () => {
    const manifest = repositoryFile("k8s/observability/app-observability.yaml");
    const contracts: Array<[string, string[]]> = [
      ["DailyEvNewsMongoQueryLatencyHigh", ["> 0.25", "for: 10m", "owner: data-reliability"]],
      ["DailyEvNewsMongoPoolSaturation", ["> 0.80", "for: 10m", "owner: data-reliability"]],
      ["DailyEvNewsMongoWorkingSetPressure", ["> 0.85", "for: 15m", "owner: data-reliability"]],
      ["DailyEvNewsMongoDiskCritical", ["> 92", "for: 5m", "owner: data-reliability"]],
      ["DailyEvNewsMongoReplicationLag", ["> 30", "for: 5m", "owner: data-reliability"]],
      ["DailyEvNewsMongoTransactionAbortRate", [">= 3", "> 0.10", "owner: data-reliability"]],
      ["DailyEvNewsOutboxDeliveryStalled", ["> 300", "for: 10m", "owner: platform-reliability"]],
      ["DailyEvNewsDeadLetterOpen", ["> 0", "for: 5m", "owner: platform-reliability"]],
    ];

    for (const [name, expected] of contracts) {
      const block = alertBlock(manifest, name);
      for (const token of expected) expect(block, `${name} must contain ${token}`).toContain(token);
      expect(block).toContain("runbook_url: docs/RUNBOOK.md#database-and-delivery-alerts");
    }
  });
});
