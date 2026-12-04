#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NAMESPACE="${K8S_NAMESPACE:-daily-ev-news}"
CONTEXT="${K8S_CONTEXT:-docker-desktop}"
APP_IMAGE="${K8S_APP_IMAGE:-daily-ev-news-agent-node:k8s-local}"
MOCK_LLM_IMAGE="${K8S_MOCK_LLM_IMAGE:-daily-ev-news-llm-mock:k8s-local}"
OVERLAY="${K8S_OVERLAY:-local-reliability}"
OVERLAY_DIR="${ROOT_DIR}/k8s/overlays/${OVERLAY}"

if [[ "$(kubectl config current-context)" != "${CONTEXT}" ]]; then
  echo "[k8s] refusing to deploy: current context is not ${CONTEXT}" >&2
  echo "[k8s] set K8S_CONTEXT explicitly after selecting the intended local context" >&2
  exit 1
fi

kubectl --context "${CONTEXT}" get node >/dev/null

if [[ ! -f "${OVERLAY_DIR}/kustomization.yaml" ]]; then
  echo "[k8s] overlay does not exist: ${OVERLAY}" >&2
  exit 1
fi

echo "[k8s] building ${APP_IMAGE}"
docker build --tag "${APP_IMAGE}" "${ROOT_DIR}/nodejs"

echo "[k8s] building ${MOCK_LLM_IMAGE}"
docker build --tag "${MOCK_LLM_IMAGE}" --file "${ROOT_DIR}/nodejs/Dockerfile.mock-local-llm" "${ROOT_DIR}/nodejs"

APP_IMAGE_DIGEST="$(docker image inspect --format '{{.Id}}' "${APP_IMAGE}")"
if [[ ! "${APP_IMAGE_DIGEST}" =~ ^sha256:[a-f0-9]{64}$ ]]; then
  echo "[k8s] could not resolve the freshly built image digest for ${APP_IMAGE}" >&2
  exit 1
fi
MOCK_LLM_IMAGE_DIGEST="$(docker image inspect --format '{{.Id}}' "${MOCK_LLM_IMAGE}")"
if [[ ! "${MOCK_LLM_IMAGE_DIGEST}" =~ ^sha256:[a-f0-9]{64}$ ]]; then
  echo "[k8s] could not resolve the freshly built image digest for ${MOCK_LLM_IMAGE}" >&2
  exit 1
fi
if [[ "${APP_IMAGE}" != *:* || "${MOCK_LLM_IMAGE}" != *:* ]]; then
  echo "[k8s] local image names must include an explicit tag" >&2
  exit 1
fi
APP_IMAGE_HASH="${APP_IMAGE_DIGEST#sha256:}"
MOCK_LLM_IMAGE_HASH="${MOCK_LLM_IMAGE_DIGEST#sha256:}"
APP_DEPLOY_IMAGE="${APP_IMAGE%:*}:local-${APP_IMAGE_HASH:0:12}"
MOCK_LLM_DEPLOY_IMAGE="${MOCK_LLM_IMAGE%:*}:local-${MOCK_LLM_IMAGE_HASH:0:12}"
docker tag "${APP_IMAGE}" "${APP_DEPLOY_IMAGE}"
docker tag "${MOCK_LLM_IMAGE}" "${MOCK_LLM_DEPLOY_IMAGE}"

kubectl --context "${CONTEXT}" apply --filename "${ROOT_DIR}/k8s/base/namespace.yaml"

if ! kubectl --context "${CONTEXT}" --namespace "${NAMESPACE}" get secret daily-ev-news-secrets >/dev/null 2>&1; then
  master_key="$(openssl rand -base64 48 | tr -d '\n')"
  kubectl --context "${CONTEXT}" --namespace "${NAMESPACE}" create secret generic daily-ev-news-secrets \
    --from-literal="RUNTIME_SECRETS_MASTER_KEY=${master_key}" >/dev/null
  echo "[k8s] created daily-ev-news-secrets with a generated runtime encryption key"
fi

# Recreate immutable bootstrap Job cleanly when switching overlays or re-running init.
kubectl --context "${CONTEXT}" --namespace "${NAMESPACE}" delete job mongodb-rs-init --ignore-not-found >/dev/null 2>&1 || true

kubectl --context "${CONTEXT}" apply --kustomize "${OVERLAY_DIR}"
kubectl --context "${CONTEXT}" --namespace "${NAMESPACE}" set image \
  statefulset/daily-ev-news-agent \
  api="${APP_DEPLOY_IMAGE}"
kubectl --context "${CONTEXT}" --namespace "${NAMESPACE}" set image \
  deployment/daily-ev-news-llm \
  mock-local-llm="${MOCK_LLM_DEPLOY_IMAGE}"
kubectl --context "${CONTEXT}" --namespace "${NAMESPACE}" rollout status statefulset/mongodb --timeout=300s
kubectl --context "${CONTEXT}" --namespace "${NAMESPACE}" wait --for=condition=complete job/mongodb-rs-init --timeout=300s
kubectl --context "${CONTEXT}" --namespace "${NAMESPACE}" rollout status deployment/daily-ev-news-llm --timeout=180s
if [[ "${OVERLAY}" == "local-reliability" || "${OVERLAY}" == "local-sentinel" || "${OVERLAY}" == "local-mongo-ha" ]]; then
  kubectl --context "${CONTEXT}" --namespace "${NAMESPACE}" rollout status statefulset/redis --timeout=180s
  kubectl --context "${CONTEXT}" --namespace "${NAMESPACE}" rollout status statefulset/redpanda --timeout=240s
  kubectl --context "${CONTEXT}" --namespace "${NAMESPACE}" rollout status statefulset/rabbitmq --timeout=240s
  kubectl --context "${CONTEXT}" --namespace "${NAMESPACE}" wait --for=condition=complete job/redpanda-catalog-topic --timeout=240s
  kubectl --context "${CONTEXT}" --namespace "${NAMESPACE}" wait --for=condition=complete job/redpanda-event-topics --timeout=240s
fi
if [[ "${OVERLAY}" == "local-sentinel" ]]; then
  kubectl --context "${CONTEXT}" --namespace "${NAMESPACE}" wait \
    --for=condition=Ready pod --selector=app.kubernetes.io/name=redis --timeout=240s
  SENTINEL_MASTER="$(kubectl --context "${CONTEXT}" --namespace "${NAMESPACE}" exec redis-0 --container sentinel -- \
    redis-cli --raw -p 26379 SENTINEL get-master-addr-by-name catalogmaster | paste -sd ':' -)"
  if [[ -z "${SENTINEL_MASTER}" || "${SENTINEL_MASTER}" != *:6379 ]]; then
    echo "[k8s] Redis Sentinel did not resolve a writable master: ${SENTINEL_MASTER:-<empty>}" >&2
    exit 3
  fi
  echo "[k8s] Redis Sentinel master: ${SENTINEL_MASTER}"
fi
if [[ "${OVERLAY}" == "local-mongo-ha" ]]; then
  HA_STATUS="$(kubectl --context "${CONTEXT}" --namespace "${NAMESPACE}" exec mongodb-0 -- \
    mongosh --quiet --eval 'const st = rs.status(); const p = st.members.filter(m => m.stateStr === "PRIMARY" && m.health === 1).length; const s = st.members.filter(m => m.stateStr === "SECONDARY" && m.health === 1).length; print(p + ":" + s);')"
  if [[ "${HA_STATUS}" != "1:2" ]]; then
    echo "[k8s] MongoDB HA rs0 did not reach 1 PRIMARY and 2 SECONDARY members (got: ${HA_STATUS:-<empty>})" >&2
    exit 4
  fi
  echo "[k8s] MongoDB HA rs0 healthy (PRIMARY:SECONDARY = ${HA_STATUS})"
fi
kubectl --context "${CONTEXT}" --namespace "${NAMESPACE}" rollout restart statefulset/daily-ev-news-agent
kubectl --context "${CONTEXT}" --namespace "${NAMESPACE}" rollout status statefulset/daily-ev-news-agent --timeout=240s
RUNNING_APP_IMAGE_REFERENCE="$(kubectl --context "${CONTEXT}" --namespace "${NAMESPACE}" get pod daily-ev-news-agent-0 -o jsonpath='{.spec.containers[?(@.name=="api")].image}')"
RUNNING_APP_IMAGE_ID="$(kubectl --context "${CONTEXT}" --namespace "${NAMESPACE}" get pod daily-ev-news-agent-0 -o jsonpath='{.status.containerStatuses[?(@.name=="api")].imageID}')"
if [[ "${RUNNING_APP_IMAGE_REFERENCE}" != "${APP_DEPLOY_IMAGE}" || -z "${RUNNING_APP_IMAGE_ID}" ]]; then
  echo "[k8s] API rollout is healthy but is not using the freshly built immutable image reference." >&2
  echo "[k8s] load ${APP_IMAGE} into the Docker Desktop Kubernetes runtime or publish it to an accessible registry, then rerun." >&2
  exit 2
fi
kubectl --context "${CONTEXT}" --namespace "${NAMESPACE}" get pods,services,persistentvolumeclaims

cat <<EOF
[k8s] local deployment is ready.
[k8s] overlay: ${OVERLAY}
[k8s] open the dashboard with:
  kubectl --context ${CONTEXT} --namespace ${NAMESPACE} port-forward service/daily-ev-news-agent 8000:8000
EOF
