import { describe, expect, it } from "vitest";
import {
  assessReplicaSetQuorum,
  assertHaReplicaSetConnection,
  buildMongoConnectOptions,
  parseMongoConnectionUri,
  validateHaMongoUri,
} from "../src/infrastructure/mongodb/haTopology.js";

describe("MongoDB HA topology & URI validation", () => {
  it("parses standard multi-host replica set URIs without exposing credentials", () => {
    const parsed = parseMongoConnectionUri(
      "mongodb://news_user:supersecret@mongo-0.example.test:27017,mongo-1.example.test:27017,mongo-2.example.test:27017/daily_ev_news_agent?replicaSet=rs0&tls=true&w=majority&journal=true&retryWrites=true",
    );

    expect(parsed).toEqual({
      valid: true,
      scheme: "mongodb",
      hosts: [
        "mongo-0.example.test:27017",
        "mongo-1.example.test:27017",
        "mongo-2.example.test:27017",
      ],
      hasCredentials: true,
      tlsEnabled: true,
      tlsInsecure: false,
      replicaSet: "rs0",
      directConnection: false,
      retryWrites: true,
      writeConcernW: "majority",
      journal: true,
      readPreference: null,
    });
  });

  it("parses mongodb+srv URIs with implicit TLS", () => {
    const parsed = parseMongoConnectionUri(
      "mongodb+srv://news_user:supersecret@cluster0.example.test/daily_ev_news_agent?retryWrites=true&w=majority",
    );

    expect(parsed.valid).toBe(true);
    expect(parsed.scheme).toBe("mongodb+srv");
    expect(parsed.hosts).toEqual(["cluster0.example.test"]);
    expect(parsed.tlsEnabled).toBe(true);
    expect(parsed.writeConcernW).toBe("majority");
  });

  it("rejects single-member, directConnection, non-TLS, unauthenticated, and weak write-concern URIs", () => {
    const directResult = validateHaMongoUri(
      "mongodb://news_user:secret@mongo-0.example.test:27017/news?replicaSet=rs0&directConnection=true&tls=true",
      { requireAuth: true, requireTls: true, minSeedHosts: 3 },
    );
    expect(directResult.valid).toBe(false);
    expect(directResult.errors).toEqual(expect.arrayContaining([
      "MONGODB_URI must not enable directConnection=true in HA mode",
      "MONGODB_URI must list at least 3 seed hosts for non-SRV replica set discovery",
    ]));

    const weakWriteResult = validateHaMongoUri(
      "mongodb://mongo-0.example.test:27017,mongo-1.example.test:27017,mongo-2.example.test:27017/news?w=1&j=false&retryWrites=false&tlsInsecure=true",
      { requireAuth: true, requireTls: true, minSeedHosts: 3 },
    );
    expect(weakWriteResult.valid).toBe(false);
    expect(weakWriteResult.errors).toEqual(expect.arrayContaining([
      "MONGODB_URI must include a database identity",
      "MONGODB_URI must require TLS",
      "MONGODB_URI must not disable TLS certificate verification",
      "MONGODB_URI must specify replicaSet for non-SRV replica set discovery",
      "MONGODB_URI must not weaken write concern below majority",
      "MONGODB_URI must not disable journaled writes",
      "MONGODB_URI must not disable retryWrites",
    ]));

    const missingUri = validateHaMongoUri("", { requireAuth: false, requireTls: false, minSeedHosts: 3 });
    expect(missingUri.valid).toBe(false);
    expect(missingUri.errors).toContain("MONGODB_URI must be a valid mongodb:// or mongodb+srv:// URI");
  });

  it("accepts a 3-member HA URI and an SRV managed MongoDB URI", () => {
    expect(validateHaMongoUri(
      "mongodb://news_user:secret@mongo-0.example.test:27017,mongo-1.example.test:27017,mongo-2.example.test:27017/news?replicaSet=rs0&tls=true&w=majority&j=true",
      { requireAuth: true, requireTls: true, minSeedHosts: 3 },
    )).toMatchObject({ valid: true, errors: [] });

    expect(validateHaMongoUri(
      "mongodb+srv://news_user:secret@atlas.example.test/news?w=majority&retryWrites=true",
      { requireAuth: true, requireTls: true, minSeedHosts: 3 },
    )).toMatchObject({ valid: true, errors: [] });
  });

  it("assesses a healthy 3-voting-member PSS replica set as quorum and majority-write ready", () => {
    const assessment = assessReplicaSetQuorum(
      {
        set: "rs0",
        members: [
          { _id: 0, name: "mongodb-0.mongodb:27017", stateStr: "PRIMARY", health: 1, optimeDate: new Date("2026-12-04T10:00:10Z") },
          { _id: 1, name: "mongodb-1.mongodb:27017", stateStr: "SECONDARY", health: 1, optimeDate: new Date("2026-12-04T10:00:09Z") },
          { _id: 2, name: "mongodb-2.mongodb:27017", stateStr: "SECONDARY", health: 1, optimeDate: new Date("2026-12-04T10:00:08Z") },
        ],
      },
      {
        replConfig: {
          members: [
            { _id: 0, host: "mongodb-0.mongodb:27017", votes: 1, priority: 2 },
            { _id: 1, host: "mongodb-1.mongodb:27017", votes: 1, priority: 1 },
            { _id: 2, host: "mongodb-2.mongodb:27017", votes: 1, priority: 1 },
          ],
        },
        expectedMinVotingMembers: 3,
        maxAllowedLagSeconds: 30,
      },
    );

    expect(assessment.ok).toBe(true);
    expect(assessment.errors).toEqual([]);
    expect(assessment.votingMembersCount).toBe(3);
    expect(assessment.healthyVotingMembersCount).toBe(3);
    expect(assessment.dataBearingHealthyCount).toBe(3);
    expect(assessment.quorumThreshold).toBe(2);
    expect(assessment.hasQuorum).toBe(true);
    expect(assessment.hasWritablePrimary).toBe(true);
    expect(assessment.majorityWriteCapable).toBe(true);
    expect(assessment.primaryHost).toBe("mongodb-0.mongodb:27017");
    expect(assessment.maxReplicationLagSeconds).toBe(2);
  });

  it("keeps quorum when 1 of 3 voting members fails, and loses quorum when 2 of 3 fail", () => {
    const degradedTwoHealthy = assessReplicaSetQuorum({
      set: "rs0",
      members: [
        { _id: 0, name: "mongodb-0.mongodb:27017", stateStr: "PRIMARY", health: 1, optimeDate: new Date("2026-12-04T10:00:10Z") },
        { _id: 1, name: "mongodb-1.mongodb:27017", stateStr: "SECONDARY", health: 1, optimeDate: new Date("2026-12-04T10:00:09Z") },
        { _id: 2, name: "mongodb-2.mongodb:27017", stateStr: "(not reachable/healthy)", health: 0 },
      ],
    });
    expect(degradedTwoHealthy.ok).toBe(true);
    expect(degradedTwoHealthy.hasQuorum).toBe(true);
    expect(degradedTwoHealthy.majorityWriteCapable).toBe(true);

    const minorityOnly = assessReplicaSetQuorum({
      set: "rs0",
      members: [
        { _id: 0, name: "mongodb-0.mongodb:27017", stateStr: "SECONDARY", health: 1 },
        { _id: 1, name: "mongodb-1.mongodb:27017", stateStr: "(not reachable/healthy)", health: 0 },
        { _id: 2, name: "mongodb-2.mongodb:27017", stateStr: "(not reachable/healthy)", health: 0 },
      ],
    });
    expect(minorityOnly.ok).toBe(false);
    expect(minorityOnly.hasQuorum).toBe(false);
    expect(minorityOnly.hasWritablePrimary).toBe(false);
    expect(minorityOnly.majorityWriteCapable).toBe(false);
    expect(minorityOnly.errors.length).toBeGreaterThan(0);
  });

  it("detects PSA data-bearing majority loss and excessive replication lag", () => {
    const psaDegraded = assessReplicaSetQuorum(
      {
        set: "rs0",
        members: [
          { _id: 0, name: "m1:27017", stateStr: "PRIMARY", health: 1, optimeDate: new Date("2026-12-04T10:01:00Z") },
          { _id: 1, name: "m2:27017", stateStr: "DOWN", health: 0 },
          { _id: 2, name: "m3:27017", stateStr: "ARBITER", health: 1 },
        ],
      },
      {
        replConfig: {
          members: [
            { _id: 0, host: "m1:27017", votes: 1 },
            { _id: 1, host: "m2:27017", votes: 1 },
            { _id: 2, host: "m3:27017", votes: 1, arbiterOnly: true },
          ],
        },
      },
    );

    expect(psaDegraded.ok).toBe(false);
    expect(psaDegraded.hasQuorum).toBe(true);
    expect(psaDegraded.majorityWriteCapable).toBe(false);
    expect(psaDegraded.errors).toContain("Replica set lacks a majority of healthy data-bearing voting members for w:majority");

    const lagging = assessReplicaSetQuorum({
      set: "rs0",
      members: [
        { _id: 0, name: "m1:27017", stateStr: "PRIMARY", health: 1, optimeDate: new Date("2026-12-04T10:01:00Z") },
        { _id: 1, name: "m2:27017", stateStr: "SECONDARY", health: 1, optimeDate: new Date("2026-12-04T10:00:00Z") },
        { _id: 2, name: "m3:27017", stateStr: "SECONDARY", health: 1, optimeDate: new Date("2026-12-04T10:00:59Z") },
      ],
    }, { maxAllowedLagSeconds: 30 });
    expect(lagging.ok).toBe(false);
    expect(lagging.maxReplicationLagSeconds).toBe(60);
    expect(lagging.errors).toContain("Replica set secondary lag 60.0s exceeds threshold 30s");
  });

  it("builds Mongoose connect options with majority writeConcern and retryable reads/writes", () => {
    const opts = buildMongoConnectOptions({
      maxPoolSize: 40,
      minPoolSize: 2,
      serverSelectionTimeoutMS: 10_000,
      socketTimeoutMS: 120_000,
      maxIdleTimeMS: 60_000,
      autoIndex: false,
    });

    expect(opts).toMatchObject({
      maxPoolSize: 40,
      minPoolSize: 2,
      retryWrites: true,
      retryReads: true,
      writeConcern: { w: "majority", j: true },
      monitorCommands: true,
      family: 4,
    });
  });

  it("asserts HA replica set quorum and skips member count checks on mongos", () => {
    expect(() => assertHaReplicaSetConnection(
      { msg: "isdbgrid" },
      undefined,
      undefined,
      { requireHa: true },
    )).not.toThrow();

    expect(() => assertHaReplicaSetConnection(
      { setName: "rs0", isWritablePrimary: true },
      {
        set: "rs0",
        members: [{ _id: 0, name: "mongodb:27017", stateStr: "PRIMARY", health: 1 }],
      },
      undefined,
      { requireHa: true, expectedMinVotingMembers: 3 },
    )).toThrow(/voting members/);
  });
});
