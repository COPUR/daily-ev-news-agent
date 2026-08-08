#!/usr/bin/env bash
set -euo pipefail

CONTEXT="${K8S_CONTEXT:-docker-desktop}"
NAMESPACE="${K8S_NAMESPACE:-daily-ev-news}"
OBSERVABILITY_NAMESPACE="${OBSERVABILITY_NAMESPACE:-observability}"
OBSERVABILITY_AGENT_NAMESPACE="${OBSERVABILITY_AGENT_NAMESPACE:-observability-agents}"
HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:8000/health/verbose?probe=false}"
PROMETHEUS_URL="${PROMETHEUS_URL:-http://127.0.0.1:9090}"
INTERVAL_SECONDS="${OBSERVE_INTERVAL_SECONDS:-10}"
EVENT_WINDOW_SECONDS="${OBSERVE_EVENT_WINDOW_SECONDS:-120}"
OBSERVE_ONCE="${OBSERVE_ONCE:-false}"
APP_WORKLOAD="${OBSERVE_APP_WORKLOAD:-statefulset/daily-ev-news-agent}"
APP_CONTAINER="${OBSERVE_APP_CONTAINER:-api}"

if ! [[ "${INTERVAL_SECONDS}" =~ ^[1-9][0-9]*$ && "${EVENT_WINDOW_SECONDS}" =~ ^[1-9][0-9]*$ ]]; then
  echo "OBSERVE_INTERVAL_SECONDS and OBSERVE_EVENT_WINDOW_SECONDS must be positive integers" >&2
  exit 2
fi
if [[ "${OBSERVE_ONCE}" != "true" && "${OBSERVE_ONCE}" != "false" ]]; then
  echo "OBSERVE_ONCE must be true or false" >&2
  exit 2
fi

for command in kubectl curl jq; do
  if ! command -v "${command}" >/dev/null 2>&1; then
    echo "Missing required command: ${command}" >&2
    exit 2
  fi
done

if [[ "$(kubectl config current-context 2>/dev/null)" != "${CONTEXT}" ]]; then
  echo "Refusing to observe unexpected Kubernetes context; expected ${CONTEXT}" >&2
  exit 3
fi

redact() {
  sed -E \
    -e 's#(mongodb(\+srv)?://[^:/@[:space:]]+:)[^@/[:space:]]+@#\1[REDACTED]@#g' \
    -e 's#([Bb]earer[[:space:]]+)[A-Za-z0-9._~+/=-]+#\1[REDACTED]#g' \
    -e 's#((password|token|secret|authorization|api[-_]?key)[" ]*[:=][" ]*)[^, }&"]+#\1[REDACTED]#Ig'
}

emit() {
  local severity="$1"
  local source="$2"
  local message="$3"
  printf '%s severity=%s source=%s %s\n' \
    "$(date -u +'%Y-%m-%dT%H:%M:%SZ')" \
    "${severity}" \
    "${source}" \
    "${message}" | redact
}

previous_health=""
previous_pods=""
previous_events=""
previous_observability_pods=""
previous_alerts=""
first_iteration=true

emit info observer "started context=${CONTEXT} namespace=${NAMESPACE} intervalSeconds=${INTERVAL_SECONDS}"
emit info observer "readOnly=true persistence=none secretRedaction=enabled"

while true; do
  if pod_payload="$(kubectl --context "${CONTEXT}" --namespace "${NAMESPACE}" get pods -o json 2>&1)"; then
    pod_snapshot="$(
      jq -r '
          .items[]
          | .metadata.name as $name
          | ([.status.containerStatuses[]? | select(.ready != true) | (.state.waiting.reason // .state.terminated.reason // "not-ready")] | unique) as $reasons
          | ([.status.containerStatuses[]? | .restartCount] | add // 0) as $restarts
          | select(.status.phase != "Succeeded")
          | select(.status.phase != "Running" or ($reasons | length) > 0)
          | "pod=\($name) phase=\(.status.phase // "unknown") reasons=\($reasons | join(",")) restarts=\($restarts)"
        ' <<<"${pod_payload}" 2>/dev/null || printf 'observerError=invalid_pod_payload'
    )"
  else
    pod_snapshot="observerError=$(printf '%s' "${pod_payload}" | head -c 600)"
  fi
  if [[ "${pod_snapshot}" != "${previous_pods}" || "${first_iteration}" == true ]]; then
    if [[ -n "${pod_snapshot}" ]]; then
      while IFS= read -r line; do
        emit error kubernetes "${line}"
      done <<<"${pod_snapshot}"
    elif [[ -n "${previous_pods}" || "${first_iteration}" == true ]]; then
      emit info kubernetes "all workload pods ready"
    fi
    previous_pods="${pod_snapshot}"
  fi

  observability_snapshot=""
  for visibility_namespace in "${OBSERVABILITY_NAMESPACE}" "${OBSERVABILITY_AGENT_NAMESPACE}"; do
    if observability_payload="$(kubectl --context "${CONTEXT}" --namespace "${visibility_namespace}" get pods -o json 2>/dev/null)"; then
      namespace_snapshot="$(
        jq -r --arg namespace "${visibility_namespace}" '
            .items[]
            | .metadata.name as $name
            | ([.status.containerStatuses[]? | select(.ready != true) | (.state.waiting.reason // .state.terminated.reason // "not-ready")] | unique) as $reasons
            | ([.status.containerStatuses[]? | .restartCount] | add // 0) as $restarts
            | select(.status.phase != "Succeeded")
            | select(.status.phase != "Running" or ($reasons | length) > 0)
            | "namespace=\($namespace) pod=\($name) phase=\(.status.phase // "unknown") reasons=\($reasons | join(",")) restarts=\($restarts)"
          ' <<<"${observability_payload}" 2>/dev/null || printf 'namespace=%s observerError=invalid_pod_payload' "${visibility_namespace}"
      )"
      [[ -n "${namespace_snapshot}" ]] && observability_snapshot+="${namespace_snapshot}"$'\n'
    fi
  done
  observability_snapshot="${observability_snapshot%$'\n'}"
  if [[ "${observability_snapshot}" != "${previous_observability_pods}" || "${first_iteration}" == true ]]; then
    if [[ -n "${observability_snapshot}" ]]; then
      while IFS= read -r line; do
        emit error observability "${line}"
      done <<<"${observability_snapshot}"
    else
      emit info observability "all backend and telemetry-agent pods ready"
    fi
    previous_observability_pods="${observability_snapshot}"
  fi

  health_payload="$(curl --silent --show-error --max-time 8 "${HEALTH_URL}" 2>&1 || true)"
  if health_summary="$(
    jq -r '
      if type != "object" then error("invalid payload") else
        "overall=\(.status // "unknown") " +
        ([.checks[]? | select(.status == "warn" or .status == "fail") | "\(.status):\(.id)=\(.message)"] | join(" | "))
      end
    ' <<<"${health_payload}" 2>/dev/null
  )"; then
    if [[ "${health_summary}" != "${previous_health}" ]]; then
      health_severity=info
      [[ "${health_summary}" == overall=warn* ]] && health_severity=warning
      [[ "${health_summary}" == overall=fail* ]] && health_severity=error
      emit "${health_severity}" health "${health_summary}"
      previous_health="${health_summary}"
    fi
  else
    health_summary="unreachable url=${HEALTH_URL} detail=$(printf '%s' "${health_payload}" | head -c 600)"
    if [[ "${health_summary}" != "${previous_health}" ]]; then
      emit error health "${health_summary}"
      previous_health="${health_summary}"
    fi
  fi

  prometheus_payload="$(curl --silent --show-error --max-time 3 "${PROMETHEUS_URL}/api/v1/alerts" 2>/dev/null || true)"
  if alert_snapshot="$(
    jq -r \
      --arg app_namespace "${NAMESPACE}" \
      --arg observability_namespace "${OBSERVABILITY_NAMESPACE}" \
      --arg agent_namespace "${OBSERVABILITY_AGENT_NAMESPACE}" '
      select(.status == "success")
      | [.data.alerts[]?
          | select(.state == "firing" or .state == "pending")
          | select(.labels.severity == "warning" or .labels.severity == "critical")
          | select(
              (.labels.namespace // "") as $namespace
              | (.labels.service // "") as $service
              | $namespace == $app_namespace
                or $namespace == $observability_namespace
                or $namespace == $agent_namespace
                or ($service | test("^(daily-ev-news-agent|telemetry|storage)$"))
            )
          | "state=\(.state) alert=\(.labels.alertname // "unknown") severity=\(.labels.severity // "unknown") namespace=\(.labels.namespace // "unknown") summary=\(.annotations.summary // "")"]
      | sort
      | join("\n")
    ' <<<"${prometheus_payload}" 2>/dev/null
  )" && [[ -n "${prometheus_payload}" ]]; then
    if [[ "${alert_snapshot}" != "${previous_alerts}" || "${first_iteration}" == true ]]; then
      if [[ -n "${alert_snapshot}" ]]; then
        while IFS= read -r line; do
          alert_severity=warning
          [[ "${line}" == *"severity=critical"* ]] && alert_severity=error
          emit "${alert_severity}" prometheus "${line}"
        done <<<"${alert_snapshot}"
      else
        emit info prometheus "no firing or pending alerts"
      fi
      previous_alerts="${alert_snapshot}"
    fi
  fi

  event_snapshot="$(
    kubectl --context "${CONTEXT}" --namespace "${NAMESPACE}" get events -o json 2>/dev/null \
      | jq -r --argjson window "${EVENT_WINDOW_SECONDS}" '
          .items[]
          | select(.type == "Warning")
          | (.eventTime // .lastTimestamp // .metadata.creationTimestamp // "") as $timestamp
          | (($timestamp | sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601?) // 0) as $epoch
          | select($epoch > 0 and (now - $epoch) <= $window)
          | [$timestamp, .involvedObject.name, .reason, .message]
          | @tsv
        ' | sort | tail -n 8 || true
  )"
  if [[ -n "${event_snapshot}" && "${event_snapshot}" != "${previous_events}" ]]; then
    while IFS= read -r line; do
      [[ -n "${line}" ]] && emit warning event "${line}"
    done <<<"${event_snapshot}"
    previous_events="${event_snapshot}"
  fi

  log_since="${INTERVAL_SECONDS}s"
  [[ "${first_iteration}" == true ]] && log_since="2m"
  application_logs="$(
    kubectl --context "${CONTEXT}" --namespace "${NAMESPACE}" logs "${APP_WORKLOAD}" \
      --container "${APP_CONTAINER}" --since="${log_since}" --timestamps 2>&1 \
      | awk '
          /"level":(40|50|60)/ ||
          /(^|[^[:alpha:]])(warn|warning|error|fatal|exception|failed)([^[:alpha:]]|$)/ { print }
        ' | tail -n 80 || true
  )"
  if [[ -n "${application_logs}" ]]; then
    while IFS= read -r line; do
      emit warning application "${line}"
    done <<<"${application_logs}"
  fi

  first_iteration=false
  [[ "${OBSERVE_ONCE}" == "true" ]] && break
  sleep "${INTERVAL_SECONDS}"
done
