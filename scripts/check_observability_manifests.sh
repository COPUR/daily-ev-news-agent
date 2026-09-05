#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RENDER_DIR="$(mktemp -d "${TMPDIR:-/tmp}/daily-ev-observability.XXXXXX")"
REFRESH_REPOS="${OBSERVABILITY_REFRESH_REPOS:-false}"

for command in helm kubectl; do
  if ! command -v "${command}" >/dev/null 2>&1; then
    echo "${command} is required to validate observability manifests" >&2
    exit 2
  fi
done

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

render_chart() {
  local release="$1"
  local chart="$2"
  local version="$3"
  local values="$4"
  local output="${RENDER_DIR}/${release}.yaml"
  local diagnostics="${RENDER_DIR}/${release}.stderr"
  local namespace="observability"
  [[ "${release}" == "otel-collector" ]] && namespace="observability-agents"
  local chart_parent="${RENDER_DIR}/${release}-chart"
  mkdir -p "${chart_parent}"
  helm pull "${chart}" --version "${version}" --untar --untardir "${chart_parent}"
  local chart_dir
  chart_dir="$(find "${chart_parent}" -mindepth 1 -maxdepth 1 -type d -print -quit)"
  if [[ -z "${chart_dir}" ]]; then
    echo "Unable to locate downloaded chart for ${release}" >&2
    exit 3
  fi

  helm lint "${chart_dir}" --values "${values}" >"${RENDER_DIR}/${release}.lint"
  helm template "${release}" "${chart_dir}" \
    --namespace "${namespace}" \
    --values "${values}" >"${output}" 2>"${diagnostics}"

  if grep -qi "deprecated" "${diagnostics}"; then
    echo "Deprecated chart detected for ${release}" >&2
    cat "${diagnostics}" >&2
    exit 3
  fi
  test -s "${output}"
}

render_chart kube-prometheus-stack prometheus-community/kube-prometheus-stack 88.2.0 \
  "${ROOT_DIR}/k8s/observability/values/kube-prometheus-stack.yaml"
render_chart loki grafana/loki 7.2.0 \
  "${ROOT_DIR}/k8s/observability/values/loki.yaml"
render_chart tempo grafana-community/tempo 2.2.3 \
  "${ROOT_DIR}/k8s/observability/values/tempo.yaml"
render_chart otel-collector open-telemetry/opentelemetry-collector 0.168.0 \
  "${ROOT_DIR}/k8s/observability/values/otel-collector.yaml"

if grep -RniE '(supersecret|changeme|rootPassword:[[:space:]]+[^[:space:]]|adminPassword:[[:space:]]+[^[:space:]])' \
  "${ROOT_DIR}/k8s/observability"; then
  echo "Plaintext credential-like value found in observability manifests" >&2
  exit 4
fi

grep -q 'release: kube-prometheus-stack' "${ROOT_DIR}/k8s/observability/app-observability.yaml"
grep -q 'port: metrics' "${ROOT_DIR}/k8s/observability/app-observability.yaml"
grep -q 'observability.daily-ev/scrape: "true"' "${ROOT_DIR}/deploy/k8s/api-service.yaml"
grep -q 'name: metrics' "${ROOT_DIR}/deploy/k8s/api-service.yaml"
grep -q 'targetPort: metrics' "${ROOT_DIR}/deploy/k8s/api-service.yaml"
grep -q 'security.daily-ev-news.io/metrics: "true"' "${ROOT_DIR}/deploy/k8s/network-policy.yaml"
grep -q 'port: 9090' "${ROOT_DIR}/deploy/k8s/network-policy.yaml"
grep -q 'INTERNAL_METRICS_ENABLED: "true"' "${ROOT_DIR}/k8s/base/config-map.yaml"
grep -q 'name: metrics' "${ROOT_DIR}/k8s/base/services.yaml"
grep -q 'targetPort: metrics' "${ROOT_DIR}/k8s/base/services.yaml"
grep -q 'containerPort: 9090' "${ROOT_DIR}/k8s/base/stateful-set.yaml"
grep -q 'path: /ready' "${ROOT_DIR}/k8s/base/stateful-set.yaml"
grep -q 'security.daily-ev-news.io/metrics: "true"' "${ROOT_DIR}/k8s/base/network-policy.yaml"
grep -q 'container=~"api|app"' "${ROOT_DIR}/k8s/observability/app-observability.yaml"
grep -q 'timeoutSeconds: 3' "${ROOT_DIR}/deploy/k8s/api-deployment.yaml"
for reliability_alert in \
  DailyEvNewsMongoQueryLatencyHigh \
  DailyEvNewsMongoPoolSaturation \
  DailyEvNewsMongoWorkingSetPressure \
  DailyEvNewsMongoDiskCritical \
  DailyEvNewsMongoReplicationLag \
  DailyEvNewsMongoTransactionAbortRate \
  DailyEvNewsOutboxDeliveryStalled \
  DailyEvNewsDeadLetterOpen \
  DailyEvNewsAuthorizationDenialSpike
do
  grep -q "alert: ${reliability_alert}" "${ROOT_DIR}/k8s/observability/app-observability.yaml"
done
grep -q 'owner: data-reliability' "${ROOT_DIR}/k8s/observability/app-observability.yaml"
grep -q 'owner: platform-reliability' "${ROOT_DIR}/k8s/observability/app-observability.yaml"
grep -q 'owner: security-operations' "${ROOT_DIR}/k8s/observability/app-observability.yaml"
grep -q 'runbook_url: docs/RUNBOOK.md#database-and-delivery-alerts' "${ROOT_DIR}/k8s/observability/app-observability.yaml"
grep -q 'runbook_url: docs/RUNBOOK.md#security-denial-alerts' "${ROOT_DIR}/k8s/observability/app-observability.yaml"
grep -q 'pod-security.kubernetes.io/enforce: privileged' "${ROOT_DIR}/k8s/observability/namespace.yaml"
grep -q 'security.daily-ev-news.io/metrics: "true"' "${ROOT_DIR}/k8s/observability/namespace.yaml"
grep -q 'readOnly: true' "${RENDER_DIR}/otel-collector.yaml"
grep -q 'attributes/redact_spans' "${RENDER_DIR}/otel-collector.yaml"
grep -q 'transform/redact' "${RENDER_DIR}/otel-collector.yaml"
kubectl kustomize "${ROOT_DIR}/deploy/k8s" >"${RENDER_DIR}/production-api.yaml"
grep -Eq 'name: daily-ev-news-config-[a-z0-9]+' "${RENDER_DIR}/production-api.yaml"
grep -Eq 'name: daily-ev-news-secrets-[a-z0-9]+' "${RENDER_DIR}/production-api.yaml"
if grep -Eq 'name: daily-ev-news-(config|secrets)$' "${RENDER_DIR}/production-api.yaml"; then
  echo "Production ConfigMap/Secret references must be content hashed" >&2
  exit 5
fi
kubectl kustomize "${ROOT_DIR}/k8s/observability/dashboards" >"${RENDER_DIR}/grafana-reports.yaml"
grep -q 'Daily EV News Agent - Business Outcomes' "${RENDER_DIR}/grafana-reports.yaml"
grep -q 'Daily EV News Agent - Technical Operations' "${RENDER_DIR}/grafana-reports.yaml"
grep -q 'daily_ev_news_source_duration_seconds_bucket' "${RENDER_DIR}/grafana-reports.yaml"
grep -q 'daily_ev_news_mongodb_wiredtiger_cache_usage_ratio' "${RENDER_DIR}/grafana-reports.yaml"
grep -q 'daily_ev_news_outbox_oldest_undelivered_age_seconds' "${RENDER_DIR}/grafana-reports.yaml"
grep -q 'daily_ev_news_dead_letters' "${RENDER_DIR}/grafana-reports.yaml"

echo "Observability manifest validation passed; rendered output: ${RENDER_DIR}"
