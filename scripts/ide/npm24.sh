#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$script_dir/../.." && pwd)"
node_bin="$($script_dir/node24.sh --print-path)"
npm_bin="$(dirname "$node_bin")/npm"

if [[ ! -x "$npm_bin" ]]; then
  printf 'npm was not found next to the selected Node 24 binary: %s\n' "$npm_bin" >&2
  exit 1
fi

cache_scope="root"
previous=""
for argument in "$@"; do
  if [[ "$previous" == "--prefix" ]]; then
    cache_scope="$(basename "$argument")"
    break
  fi
  previous="$argument"
done

export PATH="$(dirname "$node_bin"):$PATH"
export npm_config_cache="${DAILY_EV_NPM_CACHE:-$repo_root/.runtime/npm-cache/$cache_scope}"
exec "$npm_bin" "$@"
