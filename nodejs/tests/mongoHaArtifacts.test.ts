import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const repositoryRoot = path.resolve(process.cwd(), "..");
const EXPECTED_MONGO_IMAGE = "mongo:8.0.38@sha256:9441accde1ef1963cd2c03f8b375d0e68fd0eec1ee087fb5735a4a688023e4f4";

function read(relativePath: string): string {
  return readFileSync(path.join(repositoryRoot, relativePath), "utf8");
}

describe("REL-001 MongoDB HA artifacts contract", () => {
  it("provides a digest-pinned 3-voting-member Compose HA profile", () => {
    const compose = read("docker-compose.mongo-ha.yml");

    expect(compose).toContain("mongodb-1:");
    expect(compose).toContain("mongodb-2:");
    expect(compose).toContain("mongodb-3:");
    expect(compose).toContain("mongodb-init:");
    expect(compose).toContain(EXPECTED_MONGO_IMAGE);
    expect(compose).not.toContain("8.0.37");
    expect(compose).toContain("mongodb-1:27017,mongodb-2:27017,mongodb-3:27017");
    expect(compose).toContain("w=majority");
    expect(compose).toContain("127.0.0.1:27017:27017");
    expect(compose).toContain("127.0.0.1:27018:27017");
    expect(compose).toContain("127.0.0.1:27019:27017");
    expect(compose).toContain("rs.reconfig");
    expect((compose.match(/--wiredTigerCacheSizeGB/g) || []).length).toBe(3);
    expect((compose.match(/^\s*mem_limit:\s*512m$/gm) || []).length).toBe(3);
  });

  it("provides the k8s/overlays/local-mongo-ha overlay with 3 voting members, PDB minAvailable 2, and incremental rs.reconfig", () => {
    const files = [
      "k8s/overlays/local-mongo-ha/kustomization.yaml",
      "k8s/overlays/local-mongo-ha/mongodb-ha-statefulset-patch.yaml",
      "k8s/overlays/local-mongo-ha/mongodb-ha-init-patch.yaml",
      "k8s/overlays/local-mongo-ha/mongodb-ha-config-patch.yaml",
      "k8s/overlays/local-mongo-ha/mongodb-ha-pdb.yaml",
    ];
    for (const file of files) {
      expect(existsSync(path.join(repositoryRoot, file)), `${file} must exist`).toBe(true);
    }

    const kustomization = read("k8s/overlays/local-mongo-ha/kustomization.yaml");
    const sts = read("k8s/overlays/local-mongo-ha/mongodb-ha-statefulset-patch.yaml");
    const init = read("k8s/overlays/local-mongo-ha/mongodb-ha-init-patch.yaml");
    const config = read("k8s/overlays/local-mongo-ha/mongodb-ha-config-patch.yaml");
    const pdb = read("k8s/overlays/local-mongo-ha/mongodb-ha-pdb.yaml");

    expect(kustomization).toContain("mongodb-ha-statefulset-patch.yaml");
    expect(kustomization).toContain("mongodb-ha-init-patch.yaml");
    expect(kustomization).toContain("mongodb-ha-config-patch.yaml");
    expect(kustomization).toContain("mongodb-ha-pdb.yaml");

    expect(sts).toContain("replicas: 3");
    expect(sts).toContain(EXPECTED_MONGO_IMAGE);
    expect(sts).not.toContain("8.0.37");
    expect(init).toContain(EXPECTED_MONGO_IMAGE);
    expect(init).toContain("mongodb-0.mongodb:27017");
    expect(init).toContain("mongodb-1.mongodb:27017");
    expect(init).toContain("mongodb-2.mongodb:27017");
    expect(init).toContain("rs.reconfig");
    expect(config).toContain("mongodb://mongodb-0.mongodb:27017,mongodb-1.mongodb:27017,mongodb-2.mongodb:27017/daily_ev_news_agent?replicaSet=rs0");
    expect(config).toContain("w=majority");
    expect(config).toContain('MONGODB_REQUIRE_HA: "true"');
    expect(pdb).toContain("minAvailable: 2");
  });

  it("includes REL-001 drill script and runbook covering all required drills", () => {
    const drill = read("scripts/drill-mongo-ha.sh");
    const runbook = read("docs/runbooks/mongodb-ha-drills.md");

    for (const stage of [
      "failover",
      "majority",
      "lag",
      "partition",
      "restore",
      "RPO",
      "RTO",
      "lease",
      "--dry-run",
      "mongodump",
      "mongorestore",
      "--oplog",
    ]) {
      expect(drill).toContain(stage);
    }

    expect(runbook).toContain("```mermaid");
    expect(runbook).toContain(EXPECTED_MONGO_IMAGE);
    expect(runbook).toContain("scripts/drill-mongo-ha.sh");
    expect(runbook).toContain("RPO");
    expect(runbook).toContain("RTO");
    expect(drill).toContain("--wiredTigerCacheSizeGB 0.25");
  });
});
