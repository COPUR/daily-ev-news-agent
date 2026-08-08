#!/usr/bin/env bash
set -euo pipefail

CONTEXT="${K8S_CONTEXT:-docker-desktop}"
NAMESPACE="${OBSERVABILITY_NAMESPACE:-observability}"
AGENT_NAMESPACE="${OBSERVABILITY_AGENT_NAMESPACE:-observability-agents}"

if [[ "$(kubectl config current-context)" != "${CONTEXT}" ]]; then
  echo "Unexpected context; expected ${CONTEXT}" >&2
  exit 3
fi

kubectl --context "${CONTEXT}" --namespace "${NAMESPACE}" get pods,services,persistentvolumeclaims
echo
kubectl --context "${CONTEXT}" --namespace "${AGENT_NAMESPACE}" get pods,services
echo
kubectl --context "${CONTEXT}" --namespace daily-ev-news get servicemonitor,prometheusrule
