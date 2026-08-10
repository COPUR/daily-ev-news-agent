#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$script_dir/.." && pwd)"
nodejs_root="$repo_root/nodejs"
compiled_entry="$nodejs_root/dist/editorialMcp/editorialHitlServer.js"
execution_mode="${EDITORIAL_MCP_EXECUTION_MODE:-auto}"
k8s_context="${EDITORIAL_MCP_K8S_CONTEXT:-docker-desktop}"
k8s_namespace="${EDITORIAL_MCP_K8S_NAMESPACE:-daily-ev-news}"
k8s_pod="${EDITORIAL_MCP_K8S_POD:-daily-ev-news-agent-0}"
k8s_entry="/app/dist/editorialMcp/editorialHitlServer.js"

if [[ ! "$execution_mode" =~ ^(auto|local|kubernetes)$ ]]; then
  echo "EDITORIAL_MCP_EXECUTION_MODE must be auto, local, or kubernetes." >&2
  exit 2
fi

run_in_kubernetes() {
  exec kubectl --context "$k8s_context" -n "$k8s_namespace" exec -i "$k8s_pod" -- \
    env DOTENV_CONFIG_QUIET=true node "$k8s_entry"
}

if [[ "$execution_mode" != "local" ]] && command -v kubectl >/dev/null 2>&1; then
  if kubectl --context "$k8s_context" -n "$k8s_namespace" exec "$k8s_pod" -- \
    test -f "$k8s_entry" >/dev/null 2>&1; then
    run_in_kubernetes
  fi
fi

if [[ "$execution_mode" == "kubernetes" ]]; then
  echo "Editorial MCP Kubernetes runtime is unavailable or missing $k8s_entry." >&2
  exit 1
fi

export EDITORIAL_MCP_MONGODB_URI="${EDITORIAL_MCP_MONGODB_URI:-mongodb://127.0.0.1:27018/daily_ev_news_agent?replicaSet=rs0&directConnection=true}"
export EDITORIAL_MCP_MODEL="${EDITORIAL_MCP_MODEL:-qwen3.5:latest}"

cd "$nodejs_root"
if [[ -f "$compiled_entry" ]]; then
  exec "$repo_root/scripts/ide/node24.sh" "$compiled_entry"
fi

exec "$repo_root/scripts/ide/node24.sh" \
  "$nodejs_root/node_modules/tsx/dist/cli.mjs" \
  "$nodejs_root/src/editorialMcp/editorialHitlServer.ts"
