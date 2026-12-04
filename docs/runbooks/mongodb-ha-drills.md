# Runbook: MongoDB 8 HA (`rs0`) Architecture & REL-001 Drills

Status: repository HA profile implemented under `REL-001` (`mongo:8.0.38@sha256:9441accde1ef1963cd2c03f8b375d0e68fd0eec1ee087fb5735a4a688023e4f4`).
External managed/multi-zone production deployment, TLS/authentication (`REL-002`), and scheduled off-cluster PITR retention (`REL-003`) remain target-environment cutovers.

## Topology & Quorum Model

```mermaid
flowchart LR
    app["Node API / Workers (w:majority, j:true, retryWrites:true)"] -->|"Seed list + replicaSet=rs0"| p["mongodb-0 (PRIMARY, votes=1, priority=2)"]
    app -.->|"Failover discovery"| s1["mongodb-1 (SECONDARY, votes=1, priority=1)"]
    app -.->|"Failover discovery"| s2["mongodb-2 (SECONDARY, votes=1, priority=1)"]
    p -->|"Oplog replication"| s1
    p -->|"Oplog replication"| s2
    app -->|"Fenced lease (lockToken)"| leases["runtime_leases collection"]
```

- **Three data-bearing voting members (PSS):** `votes: 1` on all three members yields election quorum `Q = floor(3 / 2) + 1 = 2`. Losing any single node preserves both primary election quorum and `w: "majority", j: true` data durability.
- **Why PSS over PSA:** A Primary-Secondary-Arbiter set retains election quorum when the Secondary fails, but drops to 1 data-bearing member so `w: "majority"` writes block or lose majority durability (`assessReplicaSetQuorum` explicitly checks `dataBearingHealthyCount >= quorumThreshold`).
- **MongoDB 8 safe reconfiguration:** Both `docker-compose.mongo-ha.yml` and `k8s/overlays/local-mongo-ha/mongodb-ha-init-patch.yaml` add missing voting members one at a time when upgrading an existing single-member `rs0` volume.
- **Runtime fencing:** `runtime_leases` combines a unique `name` index with UUID `lockToken` fencing so a slow or partitioned worker cannot release a newer worker's lease.

## Profiles

1. **Docker Compose 3-member HA:**
   ```bash
   docker compose -f docker-compose.mongo-ha.yml up -d
   ```
   Optional full application stack against 3-member `rs0`:
   ```bash
   cp nodejs/.env.example nodejs/.env
   docker compose -f docker-compose.mongo-ha.yml --profile full up -d --build
   ```

2. **Kubernetes 3-member HA (`local-mongo-ha` overlay):**
   ```bash
   K8S_OVERLAY=local-mongo-ha ./scripts/k8s-local-up.sh
   ```
   - `StatefulSet/mongodb` runs 3 replicas with host anti-affinity preference (`k8s/overlays/local-mongo-ha/mongodb-ha-statefulset-patch.yaml`).
   - `PodDisruptionBudget/mongodb` enforces `minAvailable: 2` (`k8s/overlays/local-mongo-ha/mongodb-ha-pdb.yaml`).
   - `ConfigMap/daily-ev-news-agent-config` enables `MONGODB_REQUIRE_HA=true` and `w=majority&journal=true&retryWrites=true`.

## REL-001 Drill Execution

Dry-run verification (no cluster mutation):
```bash
./scripts/drill-mongo-ha.sh --dry-run
```

Full live Compose HA drill (quorum, `w:majority`, lag, failover/RTO, network partition/minority isolation, `mongodump --oplog` / `mongorestore --oplogReplay` + RPO/RTO reconciliation, and multi-worker `runtime_leases` fencing):
```bash
./scripts/drill-mongo-ha.sh --mode compose
```

Kubernetes failover drill:
```bash
./scripts/drill-mongo-ha.sh --mode k8s
```

Direct HA readiness gate from `nodejs/`:
```bash
MONGODB_URI="mongodb://mongodb-1:27017,mongodb-2:27017,mongodb-3:27017/daily_ev_news_agent?replicaSet=rs0&w=majority&journal=true" \
  npm run mongo:distribution-readiness -- --require-ha
```

## RPO / RTO Targets & Failure Matrix

| Drill / Scenario | Expected Outcome | Verification |
| --- | --- | --- |
| Primary stepdown / failure | New primary elected <= `45s` (`RTO`), zero loss of `w:majority` writes (`RPO = 0`) | `scripts/drill-mongo-ha.sh` stage 4 |
| 1-of-3 member loss | Quorum `2/3` preserved; `w:majority` writes succeed; `lag <= 30s` | `scripts/drill-mongo-ha.sh` stages 3 & 5 |
| 2-of-3 minority isolation | Isolated minority has no writable primary and rejects `w:majority` writes (no split-brain) | `scripts/drill-mongo-ha.sh` stage 5 |
| Backup & isolated restore | `mongodump --oplog` + `mongorestore --oplogReplay` reconciles pre-backup state into isolated DB | `scripts/drill-mongo-ha.sh` stage 6 |
| Multi-worker scheduler/lease | Concurrent second worker receives `lease_not_acquired`; stale `lockToken` cannot delete active lease | `scripts/drill-mongo-ha.sh` stage 7 & `runtimeLeaseHa.test.ts` |

See also: [Kubernetes State Resilience](../architecture/KUBERNETES_STATE_RESILIENCE.md), [MongoDB 8.0.38 LTS FCV Upgrade](mongodb-8-0-fcv-upgrade.md), and [Operational Runbook](../RUNBOOK.md).
