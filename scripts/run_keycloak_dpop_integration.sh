#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
NODE_DIR="$REPO_ROOT/nodejs"
COMPOSE_FILE="$REPO_ROOT/docker-compose.auth-ui.yml"

if ! command -v docker >/dev/null 2>&1; then
  echo "Docker is required for the Keycloak DPoP integration contract." >&2
  exit 1
fi
if ! command -v openssl >/dev/null 2>&1; then
  echo "OpenSSL is required for the Keycloak DPoP integration TLS setup." >&2
  exit 1
fi
if ! docker info >/dev/null 2>&1; then
  echo "The Docker daemon is not available." >&2
  exit 1
fi
if [[ ! -x "$NODE_DIR/node_modules/.bin/tsx" ]]; then
  echo "Install nodejs dependencies with npm ci before running this contract." >&2
  exit 1
fi

KEYCLOAK_HOST_PORT="${KEYCLOAK_HOST_PORT:-18080}"
if [[ ! "$KEYCLOAK_HOST_PORT" =~ ^[0-9]+$ ]] || (( KEYCLOAK_HOST_PORT < 1024 || KEYCLOAK_HOST_PORT > 65535 )); then
  echo "KEYCLOAK_HOST_PORT must be an unprivileged TCP port (1024-65535)." >&2
  exit 1
fi

random_value() {
  node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("base64url"))'
}

export KEYCLOAK_DB_PASSWORD="$(random_value)"
export KEYCLOAK_ADMIN_USERNAME="dpop-contract-admin-$(node -e 'process.stdout.write(require("node:crypto").randomBytes(6).toString("hex"))')"
export KEYCLOAK_ADMIN_PASSWORD="$(random_value)"
export KEYCLOAK_HOST_PORT

PROJECT_SUFFIX="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(6).toString("hex"))')"
COMPOSE_PROJECT="daily-ev-dpop-$PROJECT_SUFFIX"
TLS_DIR="$(mktemp -d "${TMPDIR:-/tmp}/keycloak-db-tls.XXXXXX")"
chmod 0755 "$TLS_DIR"

openssl req -x509 -newkey rsa:2048 -nodes \
  -keyout "$TLS_DIR/ca.key" \
  -out "$TLS_DIR/ca.crt" \
  -days 2 \
  -subj "/CN=daily-ev-keycloak-db-ephemeral-ca" >/dev/null 2>&1

openssl req -newkey rsa:2048 -nodes \
  -keyout "$TLS_DIR/server.key" \
  -out "$TLS_DIR/server.csr" \
  -subj "/CN=keycloak-db" \
  -addext "subjectAltName=DNS:keycloak-db" >/dev/null 2>&1

cat >"$TLS_DIR/server.ext" <<'EXT'
basicConstraints=CA:FALSE
keyUsage=digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=DNS:keycloak-db
EXT

openssl x509 -req \
  -in "$TLS_DIR/server.csr" \
  -CA "$TLS_DIR/ca.crt" \
  -CAkey "$TLS_DIR/ca.key" \
  -CAcreateserial \
  -out "$TLS_DIR/server.crt" \
  -days 2 \
  -extfile "$TLS_DIR/server.ext" >/dev/null 2>&1

chmod 0644 "$TLS_DIR/ca.crt" "$TLS_DIR/server.crt"
chmod 0600 "$TLS_DIR/ca.key" "$TLS_DIR/server.key"

OVERRIDE_FILE="$(mktemp "${TMPDIR:-/tmp}/keycloak-dpop-override.XXXXXX.yml")"
cat >"$OVERRIDE_FILE" <<YAML
services:
  keycloak-db:
    mem_limit: 384m
    volumes:
      - ${TLS_DIR}:/run/keycloak-db-tls-src:ro
    entrypoint:
      - /bin/sh
      - -ec
      - "mkdir -p /run/keycloak-db-tls && cp /run/keycloak-db-tls-src/server.crt /run/keycloak-db-tls-src/server.key /run/keycloak-db-tls/ && chown 70:70 /run/keycloak-db-tls/server.crt /run/keycloak-db-tls/server.key && chmod 0600 /run/keycloak-db-tls/server.key && chmod 0644 /run/keycloak-db-tls/server.crt && exec docker-entrypoint.sh \"\$@\""
      - --
    command: ["postgres", "-c", "ssl=on", "-c", "ssl_cert_file=/run/keycloak-db-tls/server.crt", "-c", "ssl_key_file=/run/keycloak-db-tls/server.key", "-c", "fsync=off", "-c", "synchronous_commit=off", "-c", "full_page_writes=off"]
  keycloak:
    mem_limit: 1280m
    volumes:
      - ${TLS_DIR}/ca.crt:/etc/keycloak-db-tls/ca.crt:ro
YAML
COMPOSE=(docker compose --project-name "$COMPOSE_PROJECT" --file "$COMPOSE_FILE" --file "$OVERRIDE_FILE")

cleanup() {
  local status=$?
  trap - EXIT
  if (( status != 0 )); then
    "${COMPOSE[@]}" logs --no-color --tail 200 keycloak >&2 || true
  fi
  "${COMPOSE[@]}" down --volumes --remove-orphans >/dev/null 2>&1 || true
  rm -f "$OVERRIDE_FILE" >/dev/null 2>&1 || true
  rm -rf "$TLS_DIR" >/dev/null 2>&1 || true
  unset KEYCLOAK_DB_PASSWORD KEYCLOAK_ADMIN_PASSWORD
  exit "$status"
}
trap cleanup EXIT

"${COMPOSE[@]}" config --quiet
"${COMPOSE[@]}" up --detach keycloak

(
  cd "$NODE_DIR"
  env -u KEYCLOAK_DB_PASSWORD \
    KEYCLOAK_BASE_URL="http://127.0.0.1:$KEYCLOAK_HOST_PORT" \
    KEYCLOAK_TEST_REALM="daily-ev" \
    "$NODE_DIR/node_modules/.bin/tsx" scripts/verifyKeycloakDpopIntegration.ts
)
