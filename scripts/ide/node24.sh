#!/usr/bin/env bash
set -euo pipefail

required_major=24
required_minor=15
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

is_supported_node() {
  local candidate="$1"
  [[ -x "$candidate" ]] || return 1
  "$candidate" -e "const [major, minor] = process.versions.node.split('.').map(Number); process.exit(major === ${required_major} && minor >= ${required_minor} ? 0 : 1)" \
    >/dev/null 2>&1
}

resolve_node() {
  local candidate

  if [[ -n "${DAILY_EV_NODE24_BIN:-}" ]]; then
    if is_supported_node "$DAILY_EV_NODE24_BIN"; then
      printf '%s\n' "$DAILY_EV_NODE24_BIN"
      return 0
    fi
    printf 'DAILY_EV_NODE24_BIN does not point to Node >=24.15 <25: %s\n' "$DAILY_EV_NODE24_BIN" >&2
    return 1
  fi

  for candidate in \
    /opt/homebrew/opt/node@24/bin/node \
    /usr/local/opt/node@24/bin/node \
    "$HOME/.volta/tools/image/node/24.19.0/bin/node"; do
    if is_supported_node "$candidate"; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done

  shopt -s nullglob
  local nvm_candidates=("$HOME"/.nvm/versions/node/v24*/bin/node)
  for ((index=${#nvm_candidates[@]} - 1; index >= 0; index--)); do
    candidate="${nvm_candidates[$index]}"
    if is_supported_node "$candidate"; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done

  candidate="$(command -v node 2>/dev/null || true)"
  if [[ "$candidate" != "$script_dir/node24.sh" && "$candidate" != "$script_dir/bin/node" ]] \
    && is_supported_node "$candidate"; then
    printf '%s\n' "$candidate"
    return 0
  fi

  cat >&2 <<'EOF'
Daily EV News Agent requires Node >=24.15 <25.
Install it with `brew install node@24`, or set DAILY_EV_NODE24_BIN to a Node 24 executable.
EOF
  return 1
}

node_bin="$(resolve_node)"
if [[ "${1:-}" == "--print-path" ]]; then
  printf '%s\n' "$node_bin"
  exit 0
fi

exec "$node_bin" "$@"
