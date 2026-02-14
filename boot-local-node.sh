#!/usr/bin/env bash
set -euo pipefail

# Convenience wrapper to bootstrap + run the Node.js API + dashboard locally.
# Works on macOS/Linux (use `bash boot-local-node.sh` if not executable).

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "${ROOT_DIR}/nodejs"

npm run dev:all

