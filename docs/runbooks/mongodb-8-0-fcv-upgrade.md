# Runbook: MongoDB 8.0.37 LTS Target & Persistent K8s StatefulSet FCV Upgrade

## Why `8.0.37` LTS Replaces `8.2.4`
- MongoDB `8.2` is a short-term minor release that reached **End of Life on `2026-07-31`**.
- `k8s/base/mongodb.yaml` (StatefulSet with persistent `mongodb-data` PVC) and local Docker Compose files (`docker-compose.yml`, `nodejs/docker-compose.yml`) are pinned to **`mongo:8.0.37`** (5-year LTS track, `0 CRITICAL / 0 HIGH / 0 KEV` in `cvedetector`).

## Mandatory StatefulSet Upgrade Checklist (`k8s/base/mongodb.yaml`)
1. **Backup & RS Quorum Check:** Verify `rs.status()` healthy and capture `mongodump --oplog` / CSI PVC snapshot before rollout.
2. **Sequential Major / FCV Discipline:** Any volume initialized below `8.0` must step `6.0 -> 7.0 -> 8.0.37` via `setFeatureCompatibilityVersion` between upgrades (never skip major releases).
3. **Post-Rollout Verification (after Docker/K8s smoke test):**
   - Run live Mongo integration tests (`tests/mongodbNativePersistence.test.ts`, `tests/dashboardVendorAssets.test.ts` with assets built) plus Redis `8.4.0-alpine` & Node `24.22.1` smoke checks.
4. **Rollback:** Pin `image:` back to the prior `mongo:8.0.x` tag before advancing `FCV`, or restore the pre-upgrade PVC snapshot.
