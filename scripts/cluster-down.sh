#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
COMPOSE_FILE="${ROOT_DIR}/docker-compose.cluster.yml"
PROJECT_NAME="${CLUSTER_PROJECT_NAME:-daily-ev-news-cluster}"

docker compose -p "${PROJECT_NAME}" -f "${COMPOSE_FILE}" down --remove-orphans
echo "[cluster] stopped project ${PROJECT_NAME}"
