#!/bin/bash
# Idempotent setup of the native macOS MongoDB for DEN (ADR-0030). macOS + Homebrew only.
# Secrets: generated locally, stored ONLY in the macOS keychain (den-mongo-admin, den-mongo-den, den-mongo-keyfile)
# and ${DEN_MONGO_HOME} (default ~/.den-mongo, chmod 600/700). Nothing is printed or committed.
set -euo pipefail
export PATH=/opt/homebrew/bin:$PATH
# Dev-only connection settings for the native macOS Mongo (ADR-0030); override via env. Never used in k8s/prod.
DEN_MONGO_HOST="${DEN_MONGO_HOST:-127.0.0.1}"   # 12f-allow: dev-only default, mongod binds to loopback on the developer Mac (ADR-0030)
DEN_MONGO_PORT="${DEN_MONGO_PORT:-27017}"
DEN_MONGO_USER="${DEN_MONGO_USER:-den_app}"
DEN_MONGO_BIND_IP="${DEN_MONGO_BIND_IP:-$DEN_MONGO_HOST}"
export DEN_MONGO_HOST DEN_MONGO_PORT DEN_MONGO_USER
H="${DEN_MONGO_HOME:-$HOME/.den-mongo}"; P="$(brew --prefix)"; HERE="$(cd "$(dirname "$0")" && pwd)"
umask 077; mkdir -p "$H/tls" "$H/ca" "$H/migration"; chmod 700 "$H" "$H/tls" "$H/migration"
# 1) software (formula must be trusted: brew trust --formula mongodb/brew/mongodb-community mongodb/brew/mongodb-database-tools)
brew tap mongodb/brew >/dev/null 2>&1 || true
brew list mongodb-community@8.0 >/dev/null 2>&1 || brew install mongodb/brew/mongodb-community@8.0
brew link mongodb/brew/mongodb-community@8.0 >/dev/null 2>&1 || true
# 2) local CA + server cert (SAN: loopback names/IPs + host.docker.internal; EKU server+client for replica-set self connections)
if [ ! -f "$H/tls/ca.pem" ]; then
  openssl req -x509 -newkey rsa:3072 -nodes -keyout "$H/tls/ca.key" -out "$H/tls/ca.pem" -days 1825 \
    -subj "/CN=DEN Local Mongo CA/O=DEN" -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign"
fi
if [ ! -f "$H/tls/server.pem" ]; then
  printf 'basicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth,clientAuth\nsubjectAltName=DNS:localhost,DNS:host.docker.internal,IP:127.0.0.1,IP:::1\n' > "$H/tls/ext.cnf"   # 12f-allow: dev-only TLS SAN for the loopback-bound native Mongo cert (ADR-0030)
  openssl req -newkey rsa:3072 -nodes -keyout "$H/tls/server.key" -out "$H/tls/server.csr" -subj "/CN=localhost/O=DEN"   # 12f-allow: dev-only cert CN for the loopback-bound native Mongo (ADR-0030)
  openssl x509 -req -in "$H/tls/server.csr" -CA "$H/tls/ca.pem" -CAkey "$H/tls/ca.key" -CAcreateserial -out "$H/tls/server.crt" -days 365 -extfile "$H/tls/ext.cnf"
  cat "$H/tls/server.key" "$H/tls/server.crt" > "$H/tls/server.pem"; rm -f "$H/tls/server.csr"
fi
chmod 600 "$H"/tls/*; cp "$H/tls/ca.pem" "$H/ca/ca.pem"; chmod 644 "$H/ca/ca.pem"; chmod 755 "$H/ca"   # CA cert is public; mounted :ro into containers
# 3) keyfile + passwords (keychain only)
[ -f "$H/keyfile" ] || { openssl rand -hex 32 > "$H/keyfile"; chmod 400 "$H/keyfile"; security add-generic-password -U -a "$USER" -s den-mongo-keyfile -w "$(cat "$H/keyfile")"; }
for n in admin den; do security find-generic-password -s "den-mongo-$n" -w >/dev/null 2>&1 || security add-generic-password -U -a "$USER" -s "den-mongo-$n" -w "$(openssl rand -hex 24)"; done
# 4) config + service (brew services = launchd, authorized for mongod only)
mkdir -p "$P/var/mongodb" "$P/var/log/mongodb"
sed -e "s#__BREW_PREFIX__#$P#g" -e "s#__DEN_MONGO_HOME__#$H#g" -e "s#__DEN_MONGO_BIND_IP__#$DEN_MONGO_BIND_IP#g" -e "s#__DEN_MONGO_PORT__#$DEN_MONGO_PORT#g" "$HERE/mongod.conf.template" > "$P/etc/mongod.conf"
brew services list | grep -q 'mongodb-community@8.0 *started' && brew services restart mongodb/brew/mongodb-community@8.0 >/dev/null || brew services start mongodb/brew/mongodb-community@8.0 >/dev/null
for i in $(seq 1 30); do lsof -nP -iTCP:"$DEN_MONGO_PORT" -sTCP:LISTEN >/dev/null 2>&1 && break; sleep 1; done
# 5) replica set + users (Mongo local-connection exception on first run; later runs authenticate as denadmin). Passwords go via env, never argv/stdout.
ADMIN_PW="$(security find-generic-password -s den-mongo-admin -w)"; DEN_PW="$(security find-generic-password -s den-mongo-den -w)"; export ADMIN_PW DEN_PW
BASE="${DEN_MONGO_HOST}:${DEN_MONGO_PORT}/?directConnection=true"; TLS="--tls --tlsCAFile $H/tls/ca.pem"
JS='
try { rs.status(); } catch (e) { if (e.codeName !== "Unauthorized") rs.initiate({_id:"rs0",members:[{_id:0,host:process.env.DEN_MONGO_HOST+":"+process.env.DEN_MONGO_PORT}]}); }
let n=0; while(!db.hello().isWritablePrimary && n++<60) sleep(1000);
const a=db.getSiblingDB("admin");
if (!a.getUser("denadmin")) a.createUser({user:"denadmin",pwd:process.env.ADMIN_PW,roles:[{role:"root",db:"admin"}]});
'
JS2='
db.getSiblingDB("admin").auth("denadmin", process.env.ADMIN_PW);
const d=db.getSiblingDB("daily_ev_news_agent");
if (!d.getUser(process.env.DEN_MONGO_USER)) d.createUser({user:process.env.DEN_MONGO_USER,pwd:process.env.DEN_PW,roles:[{role:"readWrite",db:"daily_ev_news_agent"},{role:"clusterMonitor",db:"admin"}]});
print("native mongo ready");
'
# shellcheck disable=SC2086
mongosh --quiet $TLS "mongodb://$BASE" --eval "$JS" >/dev/null 2>&1 || true   # first run only (Mongo local-connection exception)
mongosh --quiet $TLS "mongodb://$BASE" --eval "$JS2"
