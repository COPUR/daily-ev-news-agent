import { beforeEach, describe, expect, it, vi } from "vitest";

describe("verifyMongoDistributionReadiness --require-ha", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("reports HA quorum assessment and fails when --require-ha is enabled on a single-member rs0", async () => {
    vi.resetModules();
    const command = vi.fn(async (cmd: Record<string, unknown>) => {
      if ("hello" in cmd) return { setName: "rs0", isWritablePrimary: true };
      if ("replSetGetStatus" in cmd) {
        return {
          set: "rs0",
          members: [{ _id: 0, name: "mongodb:27017", stateStr: "PRIMARY", health: 1 }],
        };
      }
      if ("replSetGetConfig" in cmd) {
        return { config: { members: [{ _id: 0, host: "mongodb:27017", votes: 1 }] } };
      }
      if ("collStats" in cmd) {
        return { count: 10, storageSize: 4096, totalIndexSize: 2048 };
      }
      return { ok: 1 };
    });

    vi.doMock("../src/infrastructure/mongodb/connection.js", () => ({
      connectToDatabase: vi.fn(async () => ({
        db: {
          databaseName: "daily_ev_news_agent",
          admin: () => ({ command }),
          command,
        },
      })),
      disconnectFromDatabase: vi.fn(async () => undefined),
    }));

    vi.doMock("../src/infrastructure/mongodb/models.js", () => ({
      authoritativeMongoModels: [
        {
          collection: {
            name: "raw_items",
            indexes: async () => [{ name: "_id_", key: { _id: 1 } }],
          },
        },
      ],
    }));

    vi.doMock("../src/infrastructure/mongodb/distributionPolicy.js", () => ({
      mongoDistributionPolicy: {
        version: "2026-08-08",
        shardingDecision: "deferred",
        candidates: [
          {
            collection: "raw_items",
            proposedKey: [["sourceId", 1], ["_id", 1]],
            blockers: ["test"],
          },
        ],
      },
    }));

    const { evaluateMongoDistributionReadiness } = await import(
      "../src/scripts/verifyMongoDistributionReadiness.js"
    );

    const relaxed = await evaluateMongoDistributionReadiness({ requireHa: false });
    expect(relaxed.ok).toBe(true);
    expect(relaxed.haAssessment?.votingMembersCount).toBe(1);

    const strictHa = await evaluateMongoDistributionReadiness({ requireHa: true });
    expect(strictHa.ok).toBe(false);
    expect(strictHa.failures).toEqual(
      expect.arrayContaining([expect.stringMatching(/voting members/i)]),
    );
  });

  it("passes --require-ha when 3 healthy voting members are active", async () => {
    vi.resetModules();
    const command = vi.fn(async (cmd: Record<string, unknown>) => {
      if ("hello" in cmd) return { setName: "rs0", isWritablePrimary: true };
      if ("replSetGetStatus" in cmd) {
        return {
          set: "rs0",
          members: [
            { _id: 0, name: "m1:27017", stateStr: "PRIMARY", health: 1, optimeDate: new Date("2026-12-04T10:00:05Z") },
            { _id: 1, name: "m2:27017", stateStr: "SECONDARY", health: 1, optimeDate: new Date("2026-12-04T10:00:05Z") },
            { _id: 2, name: "m3:27017", stateStr: "SECONDARY", health: 1, optimeDate: new Date("2026-12-04T10:00:04Z") },
          ],
        };
      }
      if ("replSetGetConfig" in cmd) {
        return {
          config: {
            members: [
              { _id: 0, host: "m1:27017", votes: 1 },
              { _id: 1, host: "m2:27017", votes: 1 },
              { _id: 2, host: "m3:27017", votes: 1 },
            ],
          },
        };
      }
      if ("collStats" in cmd) {
        return { count: 25, storageSize: 8192, totalIndexSize: 4096 };
      }
      return { ok: 1 };
    });

    vi.doMock("../src/infrastructure/mongodb/connection.js", () => ({
      connectToDatabase: vi.fn(async () => ({
        db: {
          databaseName: "daily_ev_news_agent",
          admin: () => ({ command }),
          command,
        },
      })),
      disconnectFromDatabase: vi.fn(async () => undefined),
    }));

    vi.doMock("../src/infrastructure/mongodb/models.js", () => ({
      authoritativeMongoModels: [
        {
          collection: {
            name: "raw_items",
            indexes: async () => [{ name: "_id_", key: { _id: 1 } }],
          },
        },
      ],
    }));

    vi.doMock("../src/infrastructure/mongodb/distributionPolicy.js", () => ({
      mongoDistributionPolicy: {
        version: "2026-08-08",
        shardingDecision: "deferred",
        candidates: [
          {
            collection: "raw_items",
            proposedKey: [["sourceId", 1], ["_id", 1]],
            blockers: ["test"],
          },
        ],
      },
    }));

    const { evaluateMongoDistributionReadiness, runMongoDistributionReadinessCli } = await import(
      "../src/scripts/verifyMongoDistributionReadiness.js"
    );

    const result = await evaluateMongoDistributionReadiness({ requireHa: true });
    expect(result.ok).toBe(true);
    expect(result.haAssessment).toMatchObject({
      ok: true,
      votingMembersCount: 3,
      healthyVotingMembersCount: 3,
      majorityWriteCapable: true,
      maxReplicationLagSeconds: 1,
    });

    await expect(runMongoDistributionReadinessCli(["--require-ha"], {})).resolves.toBe(0);
  });

  it("rejects standalone and unapproved sharded-cluster topologies and missing db handle", async () => {
    vi.resetModules();
    let mode: "standalone" | "sharded" | "no-db" = "standalone";
    const disconnectFromDatabase = vi.fn(async () => undefined);
    const command = vi.fn(async (cmd: Record<string, unknown>) => {
      if ("hello" in cmd) {
        if (mode === "sharded") return { msg: "isdbgrid" };
        return { isWritablePrimary: true };
      }
      if ("collStats" in cmd) {
        return { count: 1, storageSize: 512, totalIndexSize: 256 };
      }
      return { ok: 1 };
    });

    vi.doMock("../src/infrastructure/mongodb/connection.js", () => ({
      connectToDatabase: vi.fn(async () =>
        mode === "no-db"
          ? { db: null }
          : {
              db: {
                databaseName: "daily_ev_news_agent",
                admin: () => ({ command }),
                command,
              },
            },
      ),
      disconnectFromDatabase,
    }));

    vi.doMock("../src/infrastructure/mongodb/models.js", () => ({
      authoritativeMongoModels: [
        {
          collection: {
            name: "raw_items",
            indexes: async () => [
              { name: "_id_", key: { _id: 1 } },
              { name: "sourceId_1__id_1", key: { sourceId: 1, _id: 1 } },
              { name: "externalId_1", key: { externalId: 1 }, unique: true },
            ],
          },
        },
      ],
    }));

    vi.doMock("../src/infrastructure/mongodb/distributionPolicy.js", () => ({
      mongoDistributionPolicy: {
        version: "2026-08-08",
        shardingDecision: "deferred",
        candidates: [
          {
            collection: "raw_items",
            proposedKey: [["sourceId", 1], ["_id", 1]],
            blockers: ["test"],
          },
        ],
      },
    }));

    const { evaluateMongoDistributionReadiness, runMongoDistributionReadinessCli } = await import(
      "../src/scripts/verifyMongoDistributionReadiness.js"
    );

    const standalone = await evaluateMongoDistributionReadiness({ requireHa: false });
    expect(standalone.ok).toBe(false);
    expect(standalone.topology).toBe("standalone");
    expect(standalone.candidates[0]?.supportingIndexes).toContain("sourceId_1__id_1");
    expect(standalone.candidates[0]?.incompatibleUniqueIndexes).toContain("externalId_1");

    mode = "sharded";
    await expect(runMongoDistributionReadinessCli([], { MONGODB_REQUIRE_HA: "true" })).resolves.toBe(1);

    mode = "no-db";
    await expect(evaluateMongoDistributionReadiness()).rejects.toThrow(/no active database handle/i);
    expect(disconnectFromDatabase).toHaveBeenCalledTimes(1);
  });
});
