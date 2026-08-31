#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$script_dir/.." && pwd)"
nodejs_root="$repo_root/nodejs"
compiled_entry="$nodejs_root/dist/pipelineMcp/pipelineOperationsServer.js"

if [[ -z "${PIPELINE_MCP_OPERATOR_TOKEN:-}" ]]; then
  echo "PIPELINE_MCP_OPERATOR_TOKEN must contain a short-lived internal operator token." >&2
  exit 2
fi

export PIPELINE_MCP_MONGODB_URI="${PIPELINE_MCP_MONGODB_URI:-mongodb://127.0.0.1:27018/daily_ev_news_agent?replicaSet=rs0&directConnection=true}"

cd "$nodejs_root"
if [[ -f "$compiled_entry" ]]; then
  exec "$repo_root/scripts/ide/node24.sh" "$compiled_entry"
fi

exec "$repo_root/scripts/ide/node24.sh" \
  "$nodejs_root/node_modules/tsx/dist/cli.mjs" \
  "$nodejs_root/src/pipelineMcp/pipelineOperationsServer.ts"
