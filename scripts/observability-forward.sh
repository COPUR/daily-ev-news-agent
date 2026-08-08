#!/usr/bin/env bash
set -euo pipefail

CONTEXT="${K8S_CONTEXT:-docker-desktop}"
NAMESPACE="${OBSERVABILITY_NAMESPACE:-observability}"

if [[ "$(kubectl config current-context)" != "${CONTEXT}" ]]; then
  echo "Refusing to port-forward an unexpected context; expected ${CONTEXT}" >&2
  exit 3
fi

pids=()
cleanup() {
  for pid in "${pids[@]:-}"; do
    kill "${pid}" 2>/dev/null || true
  done
}
trap cleanup EXIT INT TERM

kubectl --context "${CONTEXT}" --namespace "${NAMESPACE}" port-forward service/kube-prometheus-stack-grafana 3000:80 &
pids+=("$!")
kubectl --context "${CONTEXT}" --namespace "${NAMESPACE}" port-forward service/kube-prometheus-stack-prometheus 9090:9090 &
pids+=("$!")
kubectl --context "${CONTEXT}" --namespace "${NAMESPACE}" port-forward service/kube-prometheus-stack-alertmanager 9093:9093 &
pids+=("$!")

echo "Grafana:      http://127.0.0.1:3000"
echo "Prometheus:   http://127.0.0.1:9090"
echo "Alertmanager: http://127.0.0.1:9093"
echo "Press Ctrl+C to stop all observability port-forwards."
wait
