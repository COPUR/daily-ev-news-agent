# Smoke Test

Start the root Compose stack or run `./scripts/k8s-local-up.sh`. MongoDB 8 must be
a writable `rs0` primary before application readiness succeeds.

```bash
cd nodejs
npm run storage:guardrails
npm run mongo:indexes
npm run mongo:reconcile
npm run mongo:query-plans
npm run mongo:distribution-readiness
curl http://127.0.0.1:8000/health
curl 'http://127.0.0.1:8000/health/verbose?probe=false'
npm run test:uat
```

Confirm that health identifies MongoDB as replica-set authority, all orphan
checks are zero, the ten critical plans use `IXSCAN` without `COLLSCAN`, the
dashboard loads, and the controlled pipeline/newsletter flow completes without
an external publication side effect.

`.runtime/uat-workflows-report.json` is a disposable test report. Application
state remains exclusively in MongoDB.
