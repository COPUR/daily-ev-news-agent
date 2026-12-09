#!/bin/bash
# Single configuration loader for the native macOS MongoDB (ADR-0030). Source it; do not execute it.
# Every DEN_MONGO_* setting is defaulted and validated here. setup.sh, migrate.sh and
# deploy/local-deliverable/make-env.sh carry no defaults of their own.
# Required: DEN_MONGO_PROFILE=host (scripts on the Mac) | container (apps in Docker reaching the host mongod).
# Secrets are never defined here: passwords and the keyfile live only in the macOS keychain.
den_mongo_fail() { echo "init-env: $*" >&2; return 1 2>/dev/null || exit 1; }

case "${DEN_MONGO_PROFILE:-}" in
  host) _den_default_host="127.0.0.1" ;;   # 12f-allow: dev-only default, mongod binds to loopback on the developer Mac (ADR-0030)
  container) _den_default_host="host.docker.internal" ;;
  "") den_mongo_fail "DEN_MONGO_PROFILE is required (host|container)" || return 1 2>/dev/null || exit 1 ;;
  *) den_mongo_fail "DEN_MONGO_PROFILE must be host or container, got '${DEN_MONGO_PROFILE}'" || return 1 2>/dev/null || exit 1 ;;
esac

DEN_MONGO_HOST="${DEN_MONGO_HOST:-$_den_default_host}"
DEN_MONGO_PORT="${DEN_MONGO_PORT:-27017}"
DEN_MONGO_USER="${DEN_MONGO_USER:-den_app}"
DEN_MONGO_BIND_IP="${DEN_MONGO_BIND_IP:-$DEN_MONGO_HOST}"
DEN_MONGO_HOME="${DEN_MONGO_HOME:-$HOME/.den-mongo}"
DEN_MONGO_CA="${DEN_MONGO_CA:-$DEN_MONGO_HOME/ca/ca.pem}"
unset _den_default_host

if ! [[ "$DEN_MONGO_PORT" =~ ^[0-9]{1,5}$ ]] || [ "$DEN_MONGO_PORT" -lt 1 ] || [ "$DEN_MONGO_PORT" -gt 65535 ]; then
  den_mongo_fail "DEN_MONGO_PORT must be 1-65535, got '${DEN_MONGO_PORT}'" || return 1 2>/dev/null || exit 1
fi
if ! [[ "$DEN_MONGO_USER" =~ ^[A-Za-z0-9_.-]{1,64}$ ]]; then
  den_mongo_fail "DEN_MONGO_USER must match [A-Za-z0-9_.-]{1,64}" || return 1 2>/dev/null || exit 1
fi
if ! [[ "$DEN_MONGO_HOST" =~ ^[A-Za-z0-9.:-]{1,253}$ ]]; then
  den_mongo_fail "DEN_MONGO_HOST is not a valid host name or IP" || return 1 2>/dev/null || exit 1
fi
if ! [[ "$DEN_MONGO_BIND_IP" =~ ^[A-Za-z0-9.:,-]{1,253}$ ]]; then
  den_mongo_fail "DEN_MONGO_BIND_IP is not a valid bind list" || return 1 2>/dev/null || exit 1
fi
export DEN_MONGO_PROFILE DEN_MONGO_HOST DEN_MONGO_PORT DEN_MONGO_USER DEN_MONGO_BIND_IP DEN_MONGO_HOME DEN_MONGO_CA
