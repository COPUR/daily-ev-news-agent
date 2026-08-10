#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONTEXT="${K8S_CONTEXT:-docker-desktop}"
NAMESPACE="${OBSERVABILITY_NAMESPACE:-observability}"
AGENT_NAMESPACE="${OBSERVABILITY_AGENT_NAMESPACE:-observability-agents}"
TIMEOUT="${OBSERVABILITY_HELM_TIMEOUT:-15m}"
REFRESH_REPOS="${OBSERVABILITY_REFRESH_REPOS:-false}"

PROMETHEUS_CHART_VERSION="88.2.0"
LOKI_CHART_VERSION="7.2.0"
TEMPO_CHART_VERSION="2.2.3"
OTEL_CHART_VERSION="0.168.0"

for command in kubectl helm; do
  if ! command -v "${command}" >/dev/null 2>&1; then
    echo "Missing required command: ${command}" >&2
    exit 2
  fi
done

if [[ "$(kubectl config current-context)" != "${CONTEXT}" ]]; then
  echo "Refusing to install observability into an unexpected context; expected ${CONTEXT}" >&2
  exit 3
fi
kubectl --context "${CONTEXT}" get node >/dev/null

if [[ "${REFRESH_REPOS}" != "true" && "${REFRESH_REPOS}" != "false" ]]; then
  echo "OBSERVABILITY_REFRESH_REPOS must be true or false" >&2
  exit 2
fi

ensure_helm_repo() {
  local name="$1"
  local url="$2"
  if helm repo list 2>/dev/null | awk 'NR > 1 { print $1 }' | grep -Fxq "${name}"; then
    if [[ "${REFRESH_REPOS}" == "true" ]]; then
      helm repo add "${name}" "${url}" --force-update >/dev/null
    fi
  else
    helm repo add "${name}" "${url}" >/dev/null
  fi
}

ensure_helm_repo prometheus-community https://prometheus-community.github.io/helm-charts
ensure_helm_repo grafana https://grafana.github.io/helm-charts
ensure_helm_repo grafana-community https://grafana-community.github.io/helm-charts
ensure_helm_repo open-telemetry https://open-telemetry.github.io/opentelemetry-helm-charts
if [[ "${REFRESH_REPOS}" == "true" ]]; then
  helm repo update >/dev/null
fi

kubectl --context "${CONTEXT}" apply --filename "${ROOT_DIR}/k8s/observability/namespace.yaml"

helm upgrade --install kube-prometheus-stack prometheus-community/kube-prometheus-stack \
  --kube-context "${CONTEXT}" \
  --namespace "${NAMESPACE}" \
  --version "${PROMETHEUS_CHART_VERSION}" \
  --values "${ROOT_DIR}/k8s/observability/values/kube-prometheus-stack.yaml" \
  --rollback-on-failure --wait --timeout "${TIMEOUT}" --history-max 5

helm upgrade --install loki grafana/loki \
  --kube-context "${CONTEXT}" \
  --namespace "${NAMESPACE}" \
  --version "${LOKI_CHART_VERSION}" \
  --values "${ROOT_DIR}/k8s/observability/values/loki.yaml" \
  --rollback-on-failure --wait --timeout "${TIMEOUT}" --history-max 5

helm upgrade --install tempo grafana-community/tempo \
  --kube-context "${CONTEXT}" \
  --namespace "${NAMESPACE}" \
  --version "${TEMPO_CHART_VERSION}" \
  --values "${ROOT_DIR}/k8s/observability/values/tempo.yaml" \
  --rollback-on-failure --wait --timeout "${TIMEOUT}" --history-max 5

helm upgrade --install otel-collector open-telemetry/opentelemetry-collector \
  --kube-context "${CONTEXT}" \
  --namespace "${AGENT_NAMESPACE}" \
  --version "${OTEL_CHART_VERSION}" \
  --values "${ROOT_DIR}/k8s/observability/values/otel-collector.yaml" \
  --rollback-on-failure --wait --timeout "${TIMEOUT}" --history-max 5

kubectl --context "${CONTEXT}" apply --filename "${ROOT_DIR}/k8s/observability/agent-network-policy.yaml"
kubectl --context "${CONTEXT}" apply --filename "${ROOT_DIR}/k8s/observability/app-observability.yaml"
kubectl --context "${CONTEXT}" apply --filename "${ROOT_DIR}/k8s/observability/grafana-dashboard.yaml"
kubectl --context "${CONTEXT}" apply --kustomize "${ROOT_DIR}/k8s/observability/dashboards"

echo "[observability] stack ready on context ${CONTEXT}"
echo "[observability] start local access with: ./scripts/observability-forward.sh"
echo "[observability] read the generated Grafana password without persisting it:"
echo "  kubectl --context ${CONTEXT} --namespace ${NAMESPACE} get secret kube-prometheus-stack-grafana -o jsonpath='{.data.admin-password}' | base64 --decode; echo"
