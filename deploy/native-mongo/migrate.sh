#!/bin/bash
# Migrate daily_ev_news_agent from a containerized DEN Mongo to the native one and verify counts. No secrets printed.
# usage: migrate.sh <source-container-name>   (container is started if stopped; native must be set up via setup.sh)
set -euo pipefail
export PATH=/opt/homebrew/bin:$PATH
# Dev-only connection settings for the native macOS Mongo (ADR-0030); override via env. Never used in k8s/prod.
DEN_MONGO_HOST="${DEN_MONGO_HOST:-127.0.0.1}"   # 12f-allow: dev-only default, mongod binds to loopback on the developer Mac (ADR-0030)
DEN_MONGO_PORT="${DEN_MONGO_PORT:-27017}"
DEN_MONGO_USER="${DEN_MONGO_USER:-den_app}"
SRC="${1:?source mongo container name, e.g. deliverable-den-mongodb-1}"; H="${DEN_MONGO_HOME:-$HOME/.den-mongo}"; M="$H/migration"; umask 077; mkdir -p "$M"
COUNTS='const x=db.getSiblingDB("daily_ev_news_agent"),o={};x.getCollectionNames().sort().forEach(c=>{o[c]={docs:x[c].countDocuments({}),indexes:x[c].getIndexes().length}});print(JSON.stringify(o));'
docker start "$SRC" >/dev/null
for i in $(seq 1 30); do docker exec "$SRC" mongosh --quiet --eval 'db.hello().isWritablePrimary' 2>/dev/null | grep -q true && break; sleep 2; done
docker exec "$SRC" mongosh --quiet --eval "$COUNTS" | tail -1 > "$M/counts_source.json"
docker exec "$SRC" mongodump --quiet --db daily_ev_news_agent --archive --gzip > "$M/den.archive.gz"
DEN_PW="$(security find-generic-password -s den-mongo-den -w)"
printf 'uri: "%s"\n' "mongodb://${DEN_MONGO_USER}:${DEN_PW}@${DEN_MONGO_HOST}:${DEN_MONGO_PORT}/daily_ev_news_agent?authSource=daily_ev_news_agent&tls=true&tlsCAFile=${H}/tls/ca.pem&directConnection=true" > "$M/restore.yml"
mongorestore --config "$M/restore.yml" --gzip --archive="$M/den.archive.gz" --nsInclude 'daily_ev_news_agent.*' >/dev/null 2>"$M/restore.err" || true
rm -f "$M/restore.yml"
export DEN_PW
# native counts: authenticate inside mongosh from env (password never in argv)
mongosh --quiet --tls --tlsCAFile "$H/tls/ca.pem" "mongodb://${DEN_MONGO_HOST}:${DEN_MONGO_PORT}/?directConnection=true" --eval \
  "db.getSiblingDB('daily_ev_news_agent').auth('${DEN_MONGO_USER}', process.env.DEN_PW); $COUNTS" | tail -1 > "$M/counts_native.json"
python3 - "$M" <<'PY'
import json,sys
m=sys.argv[1]; s=json.load(open(m+"/counts_source.json")); n=json.load(open(m+"/counts_native.json"))
bad=sorted(k for k in set(s)|set(n) if s.get(k)!=n.get(k))
print("collections source/native:",len(s),len(n),"| docs:",sum(v["docs"] for v in s.values()),sum(v["docs"] for v in n.values()),"| mismatches:",bad or "none")
sys.exit(1 if bad else 0)
PY
docker stop "$SRC" >/dev/null
