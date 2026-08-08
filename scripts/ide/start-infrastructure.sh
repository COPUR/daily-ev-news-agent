#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
compose=(docker compose --project-directory "$repo_root")

"${compose[@]}" up -d --wait --wait-timeout 120 mongodb llm-mock

# Keep the one-shot replica-set initializer outside `compose --wait`: Compose
# otherwise reports its successful exit as an unavailable service.
"${compose[@]}" run --rm --no-deps mongodb-init
