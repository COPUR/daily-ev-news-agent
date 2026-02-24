#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
COMPOSE_FILE="${ROOT_DIR}/docker-compose.cluster.yml"
PROJECT_NAME="${CLUSTER_PROJECT_NAME:-daily-ev-news-cluster}"

DEFAULT_MODEL="${ROOT_DIR}/nodejs/.runtime/models/ytu-ce-cosmos/Turkish-Gemma-9b-T1/gguf/model-q4_k_m.gguf"
export LLM_MODEL_FILE="${LLM_MODEL_FILE:-${DEFAULT_MODEL}}"
export APP_HOST_PORT="${APP_HOST_PORT:-8000}"
export LLM_HOST_PORT="${LLM_HOST_PORT:-8081}"

wait_for_url() {
  local url="$1"
  local attempts="$2"
  local label="$3"

  for _ in $(seq 1 "${attempts}"); do
    if curl -fsS "${url}" >/dev/null 2>&1; then
      echo "[cluster] ${label} ready: ${url}"
      return 0
    fi
    sleep 2
  done

  echo "[cluster] timeout waiting for ${label}: ${url}" >&2
  return 1
}

if [ ! -f "${LLM_MODEL_FILE}" ]; then
  echo "[cluster] missing GGUF model: ${LLM_MODEL_FILE}" >&2
  echo "[cluster] prepare once with:" >&2
  echo "  cd ${ROOT_DIR}/nodejs && BASE_OUTTYPE=q8_0 ALLOW_REQUANTIZE=1 QUANT=Q4_K_M ./scripts/local_turkish_gemma_t1.sh setup" >&2
  exit 1
fi

if lsof -nP -iTCP:"${APP_HOST_PORT}" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "[cluster] host port ${APP_HOST_PORT} is already in use" >&2
  echo "[cluster] set APP_HOST_PORT=<free_port> and retry" >&2
  exit 1
fi

if lsof -nP -iTCP:"${LLM_HOST_PORT}" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "[cluster] host port ${LLM_HOST_PORT} is already in use" >&2
  echo "[cluster] set LLM_HOST_PORT=<free_port> and retry" >&2
  exit 1
fi

echo "[cluster] project=${PROJECT_NAME}"
echo "[cluster] app port=${APP_HOST_PORT}, llm port=${LLM_HOST_PORT}"
echo "[cluster] llm model=${LLM_MODEL_FILE}"

docker compose -p "${PROJECT_NAME}" -f "${COMPOSE_FILE}" up -d --build

wait_for_url "http://127.0.0.1:${LLM_HOST_PORT}/health" 180 "llm-gemma"
wait_for_url "http://127.0.0.1:${APP_HOST_PORT}/health" 90 "app"

echo "[cluster] system is up"
echo "[cluster] app health: http://127.0.0.1:${APP_HOST_PORT}/health"
echo "[cluster] dashboard:  http://127.0.0.1:${APP_HOST_PORT}/dashboard/"
echo "[cluster] llm health: http://127.0.0.1:${LLM_HOST_PORT}/health"
