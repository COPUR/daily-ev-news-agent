#!/usr/bin/env bash
set -euo pipefail

MODEL_PATH="${MODEL_PATH:-/models/model-q4_k_m.gguf}"
HOST="${HOST:-0.0.0.0}"
PORT="${PORT:-8081}"
CTX_SIZE="${CTX_SIZE:-4096}"
GPU_LAYERS="${GPU_LAYERS:-0}"
THREADS="${THREADS:-8}"
N_PARALLEL="${N_PARALLEL:-2}"
REASONING_BUDGET="${REASONING_BUDGET:-0}"

if [ ! -f "${MODEL_PATH}" ]; then
  echo "[llm] model file not found: ${MODEL_PATH}" >&2
  echo "[llm] mount a valid GGUF file and set MODEL_PATH if needed." >&2
  exit 1
fi

echo "[llm] starting llama-server"
echo "[llm] model=${MODEL_PATH}"
echo "[llm] listen=${HOST}:${PORT} ctx=${CTX_SIZE} gpu_layers=${GPU_LAYERS} threads=${THREADS} n_parallel=${N_PARALLEL} reasoning_budget=${REASONING_BUDGET}"

exec /usr/local/bin/llama-server \
  --model "${MODEL_PATH}" \
  --host "${HOST}" \
  --port "${PORT}" \
  --ctx-size "${CTX_SIZE}" \
  --n-gpu-layers "${GPU_LAYERS}" \
  --threads "${THREADS}" \
  --parallel "${N_PARALLEL}" \
  --reasoning-budget "${REASONING_BUDGET}"
