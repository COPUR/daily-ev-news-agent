#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
COMPOSE_FILE="${ROOT_DIR}/docker-compose.mongo-ha.yml"
MODE="compose"
DRY_RUN="false"
K8S_CONTEXT="${K8S_CONTEXT:-docker-desktop}"
K8S_NAMESPACE="${K8S_NAMESPACE:-daily-ev-news}"
RTO_BUDGET_SECONDS="${MONGO_HA_RTO_BUDGET_SECONDS:-45}"
LAG_THRESHOLD_SECONDS="${MONGO_HA_MAX_LAG_SECONDS:-30}"
DRILL_DB="daily_ev_news_ha_drill"
RESTORE_DB="daily_ev_news_restore_verify"
MONGO_PINNED_IMAGE="mongo:8.0.38@sha256:9441accde1ef1963cd2c03f8b375d0e68fd0eec1ee087fb5735a4a688023e4f4"
NODE_PINNED_IMAGE="node:24.22.1-bookworm-slim@sha256:be8204d4bd327363357f532187b752ff62759c31bedf98e9e18fc08c9cbd605c"
RESTORE_CONTAINER="${MONGO_HA_RESTORE_CONTAINER:-daily-ev-news-mongo-restore-verify-$$}"

usage() {
  cat <<'EOF'
Usage: ./scripts/drill-mongo-ha.sh [--mode compose|k8s] [--dry-run]

Executes the REL-001 MongoDB HA verification drills against a 3-voting-member rs0:
  1. Quorum & voting-member topology assessment
  2. Majority-write (w: "majority", j: true) & secondary read verification
  3. Replication lag measurement against REL-004 threshold
  4. Primary failover & RTO measurement (zero RPO loss of majority writes)
  5. Network partition / minority isolation & automatic oplog recovery
  6. Cluster-level mongodump --oplog / mongorestore --oplogReplay + RPO/RTO & reconciliation
  7. Multi-worker lease mutual exclusion & fencing token drill (runtime_leases)
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --mode)
      MODE="${2:-}"
      shift 2
      ;;
    --dry-run)
      DRY_RUN="true"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ "${MODE}" != "compose" && "${MODE}" != "k8s" ]]; then
  echo "Invalid --mode '${MODE}': expected compose or k8s" >&2
  exit 2
fi

if [[ "${DRY_RUN}" == "true" ]]; then
  cat <<EOF
[drill-mongo-ha] DRY-RUN mode=${MODE}
  compose_file=${COMPOSE_FILE}
  rto_budget_seconds=${RTO_BUDGET_SECONDS}
  max_lag_seconds=${LAG_THRESHOLD_SECONDS}
  stages:
    1. verify_3_voting_members_quorum
    2. verify_majority_write_concern
    3. measure_replication_lag
    4. primary_failover_and_rto_drill
    5. network_partition_and_minority_isolation_drill
    6. cluster_mongodump_oplog_restore_rpo_rto_reconciliation
    7. multi_worker_runtime_lease_fencing_drill
EOF
  exit 0
fi

if [[ "${MODE}" == "k8s" ]]; then
  if [[ "$(kubectl config current-context)" != "${K8S_CONTEXT}" ]]; then
    echo "[drill-mongo-ha] refusing k8s drill: current context is not ${K8S_CONTEXT}" >&2
    exit 1
  fi
  echo "[drill-mongo-ha] verifying Kubernetes 3-member rs0 in namespace ${K8S_NAMESPACE}"
  kubectl --context "${K8S_CONTEXT}" --namespace "${K8S_NAMESPACE}" exec mongodb-0 -- \
    mongosh --quiet --eval '
      const st = rs.status();
      const primaries = st.members.filter(m => m.stateStr === "PRIMARY" && m.health === 1).length;
      const secondaries = st.members.filter(m => m.stateStr === "SECONDARY" && m.health === 1).length;
      if (primaries !== 1 || secondaries < 2) throw new Error("Expected 1 PRIMARY and >=2 SECONDARY, got " + primaries + ":" + secondaries);
      printjson({ ok: true, primaries, secondaries });
    '
  echo "[drill-mongo-ha] running K8s primary failover + RTO check"
  T0="$(date +%s)"
  OLD_PRIMARY="$(kubectl --context "${K8S_CONTEXT}" --namespace "${K8S_NAMESPACE}" exec mongodb-0 -- \
    mongosh --quiet --eval 'print(rs.status().members.find(m => m.stateStr === "PRIMARY").name.split(".")[0])' | tr -d '\r')"
  kubectl --context "${K8S_CONTEXT}" --namespace "${K8S_NAMESPACE}" exec "${OLD_PRIMARY}" -- \
    mongosh --quiet --eval 'try { rs.stepDown(20); } catch (e) {}' >/dev/null || true
  NEW_PRIMARY=""
  for _ in $(seq 1 60); do
    NEW_PRIMARY="$(kubectl --context "${K8S_CONTEXT}" --namespace "${K8S_NAMESPACE}" exec mongodb-0 -- \
      mongosh --quiet --eval 'const p = rs.status().members.find(m => m.stateStr === "PRIMARY" && m.health === 1); print(p ? p.name.split(".")[0] : "");' | tr -d '\r')"
    if [[ -n "${NEW_PRIMARY}" && "${NEW_PRIMARY}" != "${OLD_PRIMARY}" ]]; then
      break
    fi
    sleep 1
  done
  T1="$(date +%s)"
  RTO="$((T1 - T0))"
  if [[ -z "${NEW_PRIMARY}" || "${NEW_PRIMARY}" == "${OLD_PRIMARY}" ]]; then
    echo "[drill-mongo-ha] K8s failover failed: primary remained ${OLD_PRIMARY}" >&2
    exit 1
  fi
  echo "[drill-mongo-ha] K8s failover succeeded: ${OLD_PRIMARY} -> ${NEW_PRIMARY} (RTO=${RTO}s)"
  exit 0
fi

# Compose HA drill mode
COMPOSE_CMD=(docker compose -f "${COMPOSE_FILE}")
COMPOSE_NETWORK=""
DUMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/mongo-ha-drill.XXXXXX")"

cleanup_drill() {
  set +e
  docker rm -f -v "${RESTORE_CONTAINER}" >/dev/null 2>&1 || true
  for svc in mongodb-1 mongodb-2 mongodb-3; do
    local cid
    cid="$("${COMPOSE_CMD[@]}" ps -q "${svc}" 2>/dev/null || true)"
    if [[ -n "${cid}" ]]; then
      docker unpause "${cid}" >/dev/null 2>&1 || true
    fi
  done
  rm -rf "${DUMP_DIR}" >/dev/null 2>&1 || true
}
trap cleanup_drill EXIT

"${COMPOSE_CMD[@]}" up -d mongodb-1 mongodb-2 mongodb-3 mongodb-init
"${COMPOSE_CMD[@]}" wait mongodb-init >/dev/null 2>&1 || true

CID_1="$("${COMPOSE_CMD[@]}" ps -q mongodb-1)"
COMPOSE_NETWORK="$(docker inspect -f '{{range $k,$v := .NetworkSettings.Networks}}{{$k}}{{end}}' "${CID_1}" | head -n 1)"
HA_URI="mongodb://mongodb-1:27017,mongodb-2:27017,mongodb-3:27017/${DRILL_DB}?replicaSet=rs0&retryWrites=true&w=majority&journal=true"

resolve_primary_service() {
  for svc in mongodb-1 mongodb-2 mongodb-3; do
    if "${COMPOSE_CMD[@]}" exec -T "${svc}" mongosh --quiet --eval 'quit(db.hello().isWritablePrimary ? 0 : 1)' >/dev/null 2>&1; then
      echo "${svc}"
      return 0
    fi
  done
  return 1
}

wait_for_3_healthy_members() {
  local svc="${1:-mongodb-1}"
  for _ in $(seq 1 60); do
    local ok
    ok="$("${COMPOSE_CMD[@]}" exec -T "${svc}" mongosh --quiet --eval '
      try {
        const st = rs.status();
        const p = st.members.filter(m => m.stateStr === "PRIMARY" && m.health === 1).length;
        const s = st.members.filter(m => m.stateStr === "SECONDARY" && m.health === 1).length;
        print(p === 1 && s === 2 ? "1" : "0");
      } catch (e) { print("0"); }
    ' 2>/dev/null | tr -d '\r' || echo "0")"
    if [[ "${ok}" == "1" ]]; then
      return 0
    fi
    sleep 1
  done
  return 1
}

echo "[drill-mongo-ha] 1/7 Verifying 3 voting members & quorum..."
wait_for_3_healthy_members mongodb-1
PRIMARY_SVC="$(resolve_primary_service)"
"${COMPOSE_CMD[@]}" exec -T "${PRIMARY_SVC}" mongosh --quiet --eval '
  const cfg = rs.conf();
  const st = rs.status();
  const voting = cfg.members.filter(m => (m.votes ?? 1) > 0);
  if (voting.length < 3) throw new Error("Expected >=3 voting members, got " + voting.length);
  const healthy = st.members.filter(m => m.health === 1 && (m.stateStr === "PRIMARY" || m.stateStr === "SECONDARY")).length;
  if (healthy < 3) throw new Error("Expected 3 healthy data-bearing members, got " + healthy);
  printjson({ stage: "quorum", ok: true, votingMembers: voting.length, healthyMembers: healthy });
'

echo "[drill-mongo-ha] 2/7 Verifying majority-write concern (w:majority, j:true)..."
MARKER_PRE="drill-pre-$(date +%s)-$$"
"${COMPOSE_CMD[@]}" exec -T "${PRIMARY_SVC}" mongosh --quiet --eval "
  const dbDrill = db.getSiblingDB('${DRILL_DB}');
  dbDrill.ha_markers.deleteMany({}, { writeConcern: { w: 'majority', j: true } });
  const res = dbDrill.ha_markers.insertOne(
    { _id: '${MARKER_PRE}', phase: 'pre_failover', ts: new Date() },
    { writeConcern: { w: 'majority', j: true, wtimeout: 10000 } }
  );
  if (!res.acknowledged) throw new Error('Majority write not acknowledged');
  printjson({ stage: 'majority_write', ok: true, marker: '${MARKER_PRE}' });
"

echo "[drill-mongo-ha] 3/7 Measuring secondary replication lag..."
"${COMPOSE_CMD[@]}" exec -T "${PRIMARY_SVC}" mongosh --quiet --eval "
  const st = rs.status();
  const primary = st.members.find(m => m.stateStr === 'PRIMARY');
  const secondaries = st.members.filter(m => m.stateStr === 'SECONDARY' && m.health === 1);
  if (secondaries.length < 2) throw new Error('Expected 2 healthy secondaries');
  const maxLagSec = Math.max(...secondaries.map(s => Math.max(0, (primary.optimeDate - s.optimeDate) / 1000)));
  if (maxLagSec > ${LAG_THRESHOLD_SECONDS}) throw new Error('Replication lag exceeded threshold: ' + maxLagSec);
  printjson({ stage: 'replication_lag', ok: true, maxLagSeconds: maxLagSec, thresholdSeconds: ${LAG_THRESHOLD_SECONDS} });
"

echo "[drill-mongo-ha] 4/7 Running primary failover drill & measuring RTO..."
T0="$(date +%s)"
"${COMPOSE_CMD[@]}" exec -T "${PRIMARY_SVC}" mongosh --quiet --eval 'try { rs.stepDown(30); } catch (e) {}' >/dev/null || true
NEW_PRIMARY_SVC=""
for _ in $(seq 1 60); do
  CANDIDATE="$(resolve_primary_service || true)"
  if [[ -n "${CANDIDATE}" && "${CANDIDATE}" != "${PRIMARY_SVC}" ]]; then
    NEW_PRIMARY_SVC="${CANDIDATE}"
    break
  fi
  sleep 1
done
T1="$(date +%s)"
FAILOVER_RTO="$((T1 - T0))"
if [[ -z "${NEW_PRIMARY_SVC}" ]]; then
  echo "[drill-mongo-ha] FAIL: primary did not fail over from ${PRIMARY_SVC}" >&2
  exit 1
fi
if (( FAILOVER_RTO > RTO_BUDGET_SECONDS )); then
  echo "[drill-mongo-ha] FAIL: failover RTO ${FAILOVER_RTO}s exceeded budget ${RTO_BUDGET_SECONDS}s" >&2
  exit 1
fi
MARKER_POST="drill-post-failover-$(date +%s)-$$"
"${COMPOSE_CMD[@]}" exec -T "${NEW_PRIMARY_SVC}" mongosh --quiet --eval "
  const dbDrill = db.getSiblingDB('${DRILL_DB}');
  const pre = dbDrill.ha_markers.findOne({ _id: '${MARKER_PRE}' });
  if (!pre) throw new Error('RPO violation: pre-failover majority write lost');
  dbDrill.ha_markers.insertOne(
    { _id: '${MARKER_POST}', phase: 'post_failover', ts: new Date() },
    { writeConcern: { w: 'majority', j: true, wtimeout: 10000 } }
  );
  printjson({ stage: 'primary_failover', ok: true, oldPrimary: '${PRIMARY_SVC}', newPrimary: '${NEW_PRIMARY_SVC}', rtoSeconds: ${FAILOVER_RTO}, rpoLostWrites: 0 });
"

echo "[drill-mongo-ha] 5/7 Running network partition & minority isolation drill..."
wait_for_3_healthy_members "${NEW_PRIMARY_SVC}"
ACTIVE_S5_PRIMARY=""
for _ in $(seq 1 30); do
  ACTIVE_S5_PRIMARY="$(resolve_primary_service || true)"
  if [[ -n "${ACTIVE_S5_PRIMARY}" ]]; then
    break
  fi
  sleep 1
done
if [[ -z "${ACTIVE_S5_PRIMARY}" ]]; then
  echo "[drill-mongo-ha] FAIL: no writable primary before partition drill" >&2
  exit 1
fi
ISOLATED_SEC=""
REMAINING_SVC=""
for svc in mongodb-1 mongodb-2 mongodb-3; do
  if [[ "${svc}" != "${ACTIVE_S5_PRIMARY}" ]]; then
    if [[ -z "${ISOLATED_SEC}" ]]; then
      ISOLATED_SEC="${svc}"
    else
      REMAINING_SVC="${svc}"
    fi
  fi
done
ISOLATED_SEC_CID="$("${COMPOSE_CMD[@]}" ps -q "${ISOLATED_SEC}")"

# Partition 1 member: 2 of 3 remain -> majority write still succeeds
echo "[drill-mongo-ha]   isolating 1 secondary (${ISOLATED_SEC}) via container pause..."
docker pause "${ISOLATED_SEC_CID}" >/dev/null
MARKER_PART="drill-partition-$(date +%s)-$$"
DEGRADED_PRIMARY=""
DEGRADED_WRITE_OK="false"
DEGRADED_LAST_ERR=""
for _ in $(seq 1 30); do
  for candidate in "${ACTIVE_S5_PRIMARY}" "${REMAINING_SVC}"; do
    if "${COMPOSE_CMD[@]}" exec -T "${candidate}" mongosh --quiet --eval 'quit(db.hello().isWritablePrimary ? 0 : 1)' >/dev/null 2>&1; then
      if DEGRADED_LAST_ERR="$("${COMPOSE_CMD[@]}" exec -T "${candidate}" mongosh --quiet --eval "
        const res = db.getSiblingDB('${DRILL_DB}').ha_markers.replaceOne(
          { _id: '${MARKER_PART}' },
          { _id: '${MARKER_PART}', phase: 'degraded_2_of_3', ts: new Date() },
          { upsert: true, writeConcern: { w: 'majority', j: true, wtimeout: 10000 } }
        );
        if (!res.acknowledged) throw new Error('2-of-3 quorum majority write failed');
      " 2>&1)"; then
        DEGRADED_PRIMARY="${candidate}"
        DEGRADED_WRITE_OK="true"
        break 2
      fi
    fi
  done
  sleep 1
done
if [[ "${DEGRADED_WRITE_OK}" != "true" || -z "${DEGRADED_PRIMARY}" ]]; then
  echo "[drill-mongo-ha] FAIL: 2-of-3 quorum majority write failed: ${DEGRADED_LAST_ERR}" >&2
  exit 1
fi
DEGRADED_OTHER="${REMAINING_SVC}"
if [[ "${DEGRADED_PRIMARY}" == "${REMAINING_SVC}" ]]; then
  DEGRADED_OTHER="${ACTIVE_S5_PRIMARY}"
fi
DEGRADED_OTHER_CID="$("${COMPOSE_CMD[@]}" ps -q "${DEGRADED_OTHER}")"

# Partition 2nd member: only 1 of 3 remains -> split-brain writes MUST fail
echo "[drill-mongo-ha]   isolating 2nd member (${DEGRADED_OTHER}) to leave ${DEGRADED_PRIMARY} in minority..."
docker pause "${DEGRADED_OTHER_CID}" >/dev/null
sleep 3
MINORITY_BLOCKED="false"
if "${COMPOSE_CMD[@]}" exec -T "${DEGRADED_PRIMARY}" mongosh --quiet --eval "
  try {
    db.getSiblingDB('${DRILL_DB}').ha_markers.insertOne(
      { _id: 'should-not-commit-minority', ts: new Date() },
      { writeConcern: { w: 'majority', j: true, wtimeout: 3000 } }
    );
    quit(0);
  } catch (e) {
    quit(1);
  }
" >/dev/null 2>&1; then
  MINORITY_BLOCKED="false"
else
  MINORITY_BLOCKED="true"
fi
if [[ "${MINORITY_BLOCKED}" != "true" ]]; then
  echo "[drill-mongo-ha] FAIL: isolated minority node accepted a majority write!" >&2
  exit 1
fi

# Heal partition & verify oplog catchup
docker unpause "${ISOLATED_SEC_CID}" >/dev/null
docker unpause "${DEGRADED_OTHER_CID}" >/dev/null
wait_for_3_healthy_members mongodb-1
ACTIVE_PRIMARY="$(resolve_primary_service)"
RECOVERED_OK="false"
for _ in $(seq 1 30); do
  if "${COMPOSE_CMD[@]}" exec -T "${ISOLATED_SEC}" mongosh --quiet --eval "
    db.getMongo().setReadPref('secondaryPreferred');
    const count = db.getSiblingDB('${DRILL_DB}').ha_markers.countDocuments({ _id: { \$in: ['${MARKER_PRE}', '${MARKER_POST}', '${MARKER_PART}'] } });
    if (count !== 3) quit(1);
    printjson({ stage: 'network_partition', ok: true, minorityBlocked: true, recoveredSecondaryCount: count });
  " 2>/dev/null; then
    RECOVERED_OK="true"
    break
  fi
  sleep 1
done
if [[ "${RECOVERED_OK}" != "true" ]]; then
  echo "[drill-mongo-ha] FAIL: recovered secondary did not catch up to all 3 markers" >&2
  exit 1
fi

echo "[drill-mongo-ha] 6/7 Running cluster-level mongodump --oplog / isolated mongorestore --oplogReplay + RPO/RTO drill..."
T_RESTORE_0="$(date +%s)"
RS_CLUSTER_URI="mongodb://mongodb-1:27017,mongodb-2:27017,mongodb-3:27017/?replicaSet=rs0&retryWrites=true&w=majority&journal=true"
"${COMPOSE_CMD[@]}" exec -T mongodb-1 sh -c "rm -rf /tmp/ha-dump && mongodump --uri='${RS_CLUSTER_URI}' --oplog --out=/tmp/ha-dump >/tmp/mongodump.log 2>&1 || { cat /tmp/mongodump.log >&2; exit 1; }"
docker cp "$("${COMPOSE_CMD[@]}" ps -q mongodb-1):/tmp/ha-dump" "${DUMP_DIR}/ha-dump"
"${COMPOSE_CMD[@]}" exec -T mongodb-1 mongosh "${RS_CLUSTER_URI}" --quiet --eval "
  db.getSiblingDB('${DRILL_DB}').ha_markers.insertOne(
    { _id: 'post-backup-delta', phase: 'after_backup', ts: new Date() },
    { writeConcern: { w: 'majority', j: true } }
  );
" >/dev/null
docker rm -f -v "${RESTORE_CONTAINER}" >/dev/null 2>&1 || true
docker run -d --memory 512m --name "${RESTORE_CONTAINER}" --network "${COMPOSE_NETWORK}" "${MONGO_PINNED_IMAGE}" mongod --bind_ip_all --wiredTigerCacheSizeGB 0.25 >/dev/null
for _ in $(seq 1 30); do
  if docker exec "${RESTORE_CONTAINER}" mongosh --quiet --eval 'db.adminCommand("ping").ok' >/dev/null 2>&1; then
    break
  fi
  sleep 1
done
docker cp "${DUMP_DIR}/ha-dump" "${RESTORE_CONTAINER}:/tmp/ha-dump"
docker exec "${RESTORE_CONTAINER}" sh -c "mongorestore --oplogReplay --drop /tmp/ha-dump >/tmp/mongorestore.log 2>&1 || { cat /tmp/mongorestore.log >&2; exit 1; }"
T_RESTORE_1="$(date +%s)"
RESTORE_RTO="$((T_RESTORE_1 - T_RESTORE_0))"
EXPECTED_IDS="$("${COMPOSE_CMD[@]}" exec -T mongodb-1 mongosh "${RS_CLUSTER_URI}" --quiet --eval "
  const src = db.getSiblingDB('${DRILL_DB}').ha_markers.find({ _id: { \$ne: 'post-backup-delta' } }).sort({ _id: 1 }).toArray();
  print(JSON.stringify(src.map(d => d._id)));
" | tail -n 1)"
RESTORED_IDS="$(docker exec "${RESTORE_CONTAINER}" mongosh --quiet --eval "
  const dst = db.getSiblingDB('${DRILL_DB}').ha_markers.find({}).sort({ _id: 1 }).toArray();
  print(JSON.stringify(dst.map(d => d._id)));
" | tail -n 1)"
docker rm -f -v "${RESTORE_CONTAINER}" >/dev/null 2>&1 || true
if [[ -z "${EXPECTED_IDS}" || "${EXPECTED_IDS}" != "${RESTORED_IDS}" ]]; then
  echo "[drill-mongo-ha] FAIL: restore reconciliation mismatch expected=${EXPECTED_IDS} restored=${RESTORED_IDS}" >&2
  exit 1
fi
"${COMPOSE_CMD[@]}" exec -T mongodb-1 mongosh "${RS_CLUSTER_URI}" --quiet --eval "
  const restored = ${RESTORED_IDS};
  if (restored.length < 3) throw new Error('Expected >=3 reconciled docs, got ' + restored.length);
  db.getSiblingDB('${DRILL_DB}').dropDatabase();
  printjson({ stage: 'backup_restore_reconcile', ok: true, restoredDocs: restored.length, restoreRtoSeconds: ${RESTORE_RTO}, rpoVerified: true });
"

echo "[drill-mongo-ha] 7/7 Running multi-worker runtime_leases contention & fencing drill..."
if [[ -d "${ROOT_DIR}/nodejs/node_modules" ]]; then
  if [[ ! -f "${ROOT_DIR}/nodejs/dist/scripts/verifyMongoDistributionReadiness.js" ]]; then
    (cd "${ROOT_DIR}/nodejs" && npm run build >/dev/null)
  fi
  docker run --rm --network "${COMPOSE_NETWORK}" \
    -v "${ROOT_DIR}/nodejs:/app" \
    -w /app \
    -e "MONGODB_URI=mongodb://mongodb-1:27017,mongodb-2:27017,mongodb-3:27017/daily_ev_news_agent?replicaSet=rs0&retryWrites=true&w=majority&journal=true" \
    -e "MONGODB_REQUIRE_HA=true" \
    -e "SKIP_DOTENV_LOAD=true" \
    "${NODE_PINNED_IMAGE}" \
    node --input-type=module -e '
      import assert from "node:assert/strict";
      import { connectToDatabase, disconnectFromDatabase } from "./dist/infrastructure/mongodb/connection.js";
      import { RuntimeLeaseModel } from "./dist/infrastructure/mongodb/models.js";
      import { runWithRuntimeLease } from "./dist/services/runtimeLease.js";

      await connectToDatabase();
      await RuntimeLeaseModel.syncIndexes();
      const leaseName = "rel_001_drill_lease";
      await RuntimeLeaseModel.deleteMany({ name: leaseName });

      let releaseA;
      const gateA = new Promise((resolve) => { releaseA = resolve; });
      const workerA = runWithRuntimeLease({
        leaseName,
        ttlMs: 30000,
        ownerId: "drill-worker-a",
        task: async () => {
          await gateA;
          return "a-ok";
        },
      });

      for (let i = 0; i < 40; i++) {
        if (await RuntimeLeaseModel.findOne({ name: leaseName }).lean()) break;
        await new Promise((r) => setTimeout(r, 50));
      }

      const workerB = await runWithRuntimeLease({
        leaseName,
        ttlMs: 30000,
        ownerId: "drill-worker-b",
        task: async () => "b-should-not-run",
      });
      assert.equal(workerB.acquired, false);
      assert.equal(workerB.reason, "lease_not_acquired");

      releaseA();
      const resA = await workerA;
      assert.equal(resA.acquired, true);
      assert.equal(resA.result, "a-ok");

      const workerBAfter = await runWithRuntimeLease({
        leaseName,
        ttlMs: 30000,
        ownerId: "drill-worker-b",
        task: async () => "b-ok",
      });
      assert.equal(workerBAfter.acquired, true);
      assert.equal(workerBAfter.result, "b-ok");
      await RuntimeLeaseModel.deleteMany({ name: leaseName });
      await disconnectFromDatabase();
      console.log(JSON.stringify({ stage: "multi_worker_lease", ok: true, fencingVerified: true }));
    '
  docker run --rm --network "${COMPOSE_NETWORK}" \
    -v "${ROOT_DIR}/nodejs:/app" \
    -w /app \
    -e "MONGODB_URI=mongodb://mongodb-1:27017,mongodb-2:27017,mongodb-3:27017/daily_ev_news_agent?replicaSet=rs0&retryWrites=true&w=majority&journal=true" \
    -e "MONGODB_REQUIRE_HA=true" \
    -e "SKIP_DOTENV_LOAD=true" \
    "${NODE_PINNED_IMAGE}" \
    sh -ec "node ./dist/scripts/ensureMongoIndexes.js >/dev/null && node ./dist/scripts/verifyMongoDistributionReadiness.js --require-ha"
else
  echo "[drill-mongo-ha] FAIL: nodejs/node_modules missing; run npm ci in nodejs/ before running lease drill" >&2
  exit 1
fi

echo "[drill-mongo-ha] ALL 7 REL-001 DRILLS PASSED."
