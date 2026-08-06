#!/usr/bin/env bash
set -euo pipefail

NAMESPACE="${K8S_NAMESPACE:-daily-ev-news}"
CONTEXT="${K8S_CONTEXT:-docker-desktop}"

if [[ "$(kubectl config current-context)" != "${CONTEXT}" ]]; then
  echo "[k8s] refusing to delete: current context is not ${CONTEXT}" >&2
  exit 1
fi

kubectl --context "${CONTEXT}" delete namespace "${NAMESPACE}" --ignore-not-found --wait=true
echo "[k8s] removed namespace ${NAMESPACE}, including its local persistent state"
