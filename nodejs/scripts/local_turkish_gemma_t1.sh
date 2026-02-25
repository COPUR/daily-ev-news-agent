#!/usr/bin/env bash
set -euo pipefail

# local_turkish_gemma_t1.sh
# Setup + run ytu-ce-cosmos/Turkish-Gemma-9b-T1 locally using llama.cpp's
# OpenAI-compatible server (/v1/chat/completions).
#
# This script is idempotent:
# - Downloads the Hugging Face model repo with git-lfs (once)
# - Converts HF safetensors -> GGUF (F16) (once)
# - Quantizes to a smaller GGUF (default: Q4_K_M) (once)
# - Runs llama-server in the background and writes a PID + log file
#
# Disk/time notes:
# - HF model download is large (~10s of GB). Conversion/quantization can take minutes.
# - Everything is stored under nodejs/.runtime/ (gitignored).
# - On Linux/Gitpod, if Homebrew isn't available, llama.cpp is built from source.

usage() {
  cat <<'EOF'
Usage:
  ./scripts/local_turkish_gemma_t1.sh [run|setup|start|stop|status|test]

Commands:
  run     Setup (download/convert/quantize) + start server + test a request (default)
  setup   Download + convert + quantize (no server start)
  start   Start server (requires GGUF exists)
  stop    Stop server if running
  status  Show server status + locations
  test    Send a tiny /v1/chat/completions request to the server

Config (env vars):
  MODEL_ID       Hugging Face model id (default: ytu-ce-cosmos/Turkish-Gemma-9b-T1)
  PORT           Server port (default: 11434)
  HOST           Server host (default: 127.0.0.1)
  BASE_OUTTYPE   GGUF outtype for HF->GGUF conversion (default: auto; chooses q8_0 if disk is tight)
  QUANT          Quantization type for llama-quantize (default: Q4_K_M)
  CTX_SIZE       Context size (default: 8192)
  GPU_LAYERS     GPU layers to offload (default: 999)
  ALLOW_REQUANTIZE  If BASE_OUTTYPE is already quantized (e.g. q8_0), allow llama-quantize to requantize (default: 0)
  REASONING_BUDGET  llama-server thinking budget (-1 unlimited, 0 disables thinking). Default: 0

Example:
  PORT=8082 QUANT=Q5_K_M ./scripts/local_turkish_gemma_t1.sh run
EOF
}

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUNTIME_DIR="${ROOT_DIR}/.runtime"
MODEL_ID="${MODEL_ID:-ytu-ce-cosmos/Turkish-Gemma-9b-T1}"
PORT="${PORT:-11434}"
HOST="${HOST:-127.0.0.1}"
BASE_OUTTYPE="${BASE_OUTTYPE:-auto}"
QUANT="${QUANT:-Q4_K_M}"
CTX_SIZE="${CTX_SIZE:-8192}"
GPU_LAYERS="${GPU_LAYERS:-999}"
ALLOW_REQUANTIZE="${ALLOW_REQUANTIZE:-0}"
REASONING_BUDGET="${REASONING_BUDGET:-0}"

MODEL_DIR="${RUNTIME_DIR}/models/${MODEL_ID}"
HF_DIR="${MODEL_DIR}/hf"
GGUF_DIR="${MODEL_DIR}/gguf"
BASE_GGUF=""
SAFE_QUANT="$(echo "${QUANT}" | tr '[:upper:]' '[:lower:]' | sed 's/[^a-z0-9]/_/g')"
Q_GGUF="${GGUF_DIR}/model-${SAFE_QUANT}.gguf"
PID_FILE="${MODEL_DIR}/llama-server.pid"
LOG_FILE="${MODEL_DIR}/llama-server.log"

LLAMA_VENDOR_DIR="${RUNTIME_DIR}/vendor/llama.cpp"
PY_VENV_DIR="${RUNTIME_DIR}/py-llama-convert"
LLAMA_BUILD_DIR="${LLAMA_VENDOR_DIR}/build"
LLAMA_SERVER_BIN="${LLAMA_SERVER_BIN:-}"
LLAMA_QUANTIZE_BIN="${LLAMA_QUANTIZE_BIN:-}"

need_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "Missing required command: $1" >&2
    exit 1
  fi
}

ensure_llama_cpp() {
  if command -v llama-server >/dev/null 2>&1 && command -v llama-quantize >/dev/null 2>&1; then
    LLAMA_SERVER_BIN="$(command -v llama-server)"
    LLAMA_QUANTIZE_BIN="$(command -v llama-quantize)"
    return 0
  fi

  # Allow explicit binary overrides if provided by the caller.
  if [ -n "${LLAMA_SERVER_BIN:-}" ] && [ -n "${LLAMA_QUANTIZE_BIN:-}" ] \
    && [ -x "${LLAMA_SERVER_BIN}" ] && [ -x "${LLAMA_QUANTIZE_BIN}" ]; then
    return 0
  fi

  # macOS path: prefer Homebrew install for convenience.
  if command -v brew >/dev/null 2>&1; then
    echo "[setup] Installing llama.cpp via Homebrew..."
    brew install llama.cpp
    if command -v llama-server >/dev/null 2>&1 && command -v llama-quantize >/dev/null 2>&1; then
      LLAMA_SERVER_BIN="$(command -v llama-server)"
      LLAMA_QUANTIZE_BIN="$(command -v llama-quantize)"
      return 0
    fi
  fi

  # Linux/Gitpod fallback: build llama.cpp from source in .runtime/vendor.
  if [ "$(uname -s)" = "Linux" ]; then
    ensure_vendor_repo
    need_cmd cmake

    local jobs="4"
    if command -v nproc >/dev/null 2>&1; then
      jobs="$(nproc)"
    fi

    echo "[setup] Building llama.cpp from source (Linux fallback)..."
    if command -v ninja >/dev/null 2>&1; then
      cmake -S "${LLAMA_VENDOR_DIR}" -B "${LLAMA_BUILD_DIR}" -G Ninja \
        -DCMAKE_BUILD_TYPE=Release -DLLAMA_BUILD_SERVER=ON -DLLAMA_BUILD_TESTS=OFF -DLLAMA_BUILD_EXAMPLES=ON
    else
      cmake -S "${LLAMA_VENDOR_DIR}" -B "${LLAMA_BUILD_DIR}" \
        -DCMAKE_BUILD_TYPE=Release -DLLAMA_BUILD_SERVER=ON -DLLAMA_BUILD_TESTS=OFF -DLLAMA_BUILD_EXAMPLES=ON
    fi
    cmake --build "${LLAMA_BUILD_DIR}" --config Release -j "${jobs}"

    local server_candidate="${LLAMA_BUILD_DIR}/bin/llama-server"
    local quant_candidate="${LLAMA_BUILD_DIR}/bin/llama-quantize"
    if [ -x "${server_candidate}" ] && [ -x "${quant_candidate}" ]; then
      LLAMA_SERVER_BIN="${server_candidate}"
      LLAMA_QUANTIZE_BIN="${quant_candidate}"
      return 0
    fi
  fi

  echo "Could not resolve llama.cpp tools (llama-server, llama-quantize)." >&2
  echo "Install via Homebrew or ensure cmake toolchain is available for source build." >&2
  exit 1
}

ensure_vendor_repo() {
  if [ -d "${LLAMA_VENDOR_DIR}/.git" ]; then
    return 0
  fi
  mkdir -p "${RUNTIME_DIR}/vendor"
  echo "[setup] Cloning llama.cpp (for HF->GGUF conversion script) ..."
  git clone --depth 1 https://github.com/ggerganov/llama.cpp "${LLAMA_VENDOR_DIR}"
}

ensure_python_venv() {
  need_cmd python3
  if [ ! -x "${PY_VENV_DIR}/.venv/bin/python" ]; then
    echo "[setup] Creating Python venv for conversion tools..."
    mkdir -p "${PY_VENV_DIR}"
    python3 -m venv "${PY_VENV_DIR}/.venv"
  fi
  # shellcheck disable=SC1091
  source "${PY_VENV_DIR}/.venv/bin/activate"
  python -m pip install --upgrade pip >/dev/null
  # Minimal deps used by llama.cpp convert scripts for HF safetensors models.
  # NOTE: llama.cpp's convert_hf_to_gguf.py imports torch even when reading safetensors.
  python -m pip install --upgrade numpy safetensors sentencepiece transformers tqdm torch >/dev/null
}

ensure_hf_model() {
  need_cmd git
  need_cmd git-lfs
  mkdir -p "$(dirname "${HF_DIR}")"
  if [ -d "${HF_DIR}/.git" ]; then
    echo "[setup] Updating Hugging Face model checkout..."
    (cd "${HF_DIR}" && git fetch --all --prune)
  else
    echo "[setup] Cloning Hugging Face model repo (git-lfs)..."
    # NOTE: This model is assumed public. If gated, authenticate with:
    #   huggingface-cli login
    # and re-run.
    GIT_LFS_SKIP_SMUDGE=1 git clone "https://huggingface.co/${MODEL_ID}" "${HF_DIR}"
  fi
  echo "[setup] Downloading model weights via git-lfs (this can take a while)..."
  (cd "${HF_DIR}" && git lfs pull)

  # Some fine-tunes omit tokenizer.model (SentencePiece) even though Gemma2 uses it.
  # llama.cpp's converter expects tokenizer.model for Gemma2 vocab export.
  if [ ! -f "${HF_DIR}/tokenizer.model" ]; then
    echo "[setup] tokenizer.model missing; fetching from base model (Turkish-Gemma-9b-v0.1)..."
    need_cmd curl
    curl -L -o "${HF_DIR}/tokenizer.model" \
      "https://huggingface.co/ytu-ce-cosmos/Turkish-Gemma-9b-v0.1/resolve/main/tokenizer.model"
  fi
}

convert_to_gguf() {
  mkdir -p "${GGUF_DIR}"

  local chosen_outtype="${BASE_OUTTYPE}"
  if [ "${chosen_outtype}" = "auto" ]; then
    # Heuristic: f16 conversion needs much more disk during conversion (HF weights + f16 GGUF).
    # If free space is low, default to q8_0 to avoid running out of disk.
    local free_gb
    free_gb="$(df -k "${ROOT_DIR}" | tail -n 1 | awk '{print int($4/1024/1024)}')"
    if [ -n "${free_gb}" ] && [ "${free_gb}" -lt 55 ]; then
      chosen_outtype="q8_0"
    else
      chosen_outtype="f16"
    fi
  fi

  BASE_GGUF="${GGUF_DIR}/model-${chosen_outtype}.gguf"
  if [ -f "${BASE_GGUF}" ]; then
    return 0
  fi
  ensure_vendor_repo
  ensure_python_venv
  local convert_script=""
  if [ -f "${LLAMA_VENDOR_DIR}/convert_hf_to_gguf.py" ]; then
    convert_script="${LLAMA_VENDOR_DIR}/convert_hf_to_gguf.py"
  elif [ -f "${LLAMA_VENDOR_DIR}/convert-hf-to-gguf.py" ]; then
    convert_script="${LLAMA_VENDOR_DIR}/convert-hf-to-gguf.py"
  fi
  if [ -z "${convert_script}" ]; then
    echo "Could not find convert_hf_to_gguf.py in ${LLAMA_VENDOR_DIR}" >&2
    exit 1
  fi
  echo "[setup] Converting HF model -> GGUF (${chosen_outtype})..."
  python "${convert_script}" --outtype "${chosen_outtype}" --outfile "${BASE_GGUF}" "${HF_DIR}"
}

quantize_gguf() {
  if [ -f "${Q_GGUF}" ]; then
    return 0
  fi
  ensure_llama_cpp
  if [ -z "${BASE_GGUF}" ]; then
    BASE_GGUF="$(ls -1 "${GGUF_DIR}"/model-*.gguf 2>/dev/null | head -n 1 || true)"
  fi
  if [ -z "${BASE_GGUF}" ] || [ ! -f "${BASE_GGUF}" ]; then
    echo "Missing base GGUF (run setup first)" >&2
    exit 1
  fi
  local allow_req=""
  if [ "${ALLOW_REQUANTIZE}" = "1" ]; then
    allow_req="--allow-requantize"
  fi
  echo "[setup] Quantizing GGUF -> ${QUANT}..."
  # If BASE_OUTTYPE is already quantized (e.g. q8_0), llama-quantize requires --allow-requantize.
  "${LLAMA_QUANTIZE_BIN}" ${allow_req} "${BASE_GGUF}" "${Q_GGUF}" "${QUANT}"
}

server_running() {
  if [ ! -f "${PID_FILE}" ]; then
    return 1
  fi
  local pid
  pid="$(cat "${PID_FILE}" 2>/dev/null || true)"
  if [ -z "${pid}" ]; then
    return 1
  fi
  if ps -p "${pid}" >/dev/null 2>&1; then
    return 0
  fi
  return 1
}

start_server() {
  ensure_llama_cpp
  if server_running; then
    echo "[start] llama-server already running (pid=$(cat "${PID_FILE}"))"
    return 0
  fi
  if [ ! -f "${Q_GGUF}" ]; then
    # Fall back to the base GGUF if present (e.g. q8_0) to save disk.
    if [ -z "${BASE_GGUF}" ]; then
      BASE_GGUF="$(ls -1 "${GGUF_DIR}"/model-*.gguf 2>/dev/null | head -n 1 || true)"
    fi
    if [ -z "${BASE_GGUF}" ] || [ ! -f "${BASE_GGUF}" ]; then
      echo "Missing GGUF. Run: ./scripts/local_turkish_gemma_t1.sh setup" >&2
      exit 1
    fi
  fi
  mkdir -p "${MODEL_DIR}"

  echo "[start] Starting llama-server on ${HOST}:${PORT} ..."
  echo "[start] Logs: ${LOG_FILE}"
  echo "[start] PID : ${PID_FILE}"

  local model_path="${Q_GGUF}"
  if [ ! -f "${model_path}" ]; then
    model_path="${BASE_GGUF}"
  fi

  # Run in background; write PID file for stop/status.
  nohup "${LLAMA_SERVER_BIN}" \
    --model "${model_path}" \
    --host "${HOST}" \
    --port "${PORT}" \
    --ctx-size "${CTX_SIZE}" \
    --n-gpu-layers "${GPU_LAYERS}" \
    --reasoning-budget "${REASONING_BUDGET}" \
    >"${LOG_FILE}" 2>&1 &
  echo $! >"${PID_FILE}"

  # Wait for the port to open (model load can take a bit on first run).
  need_cmd nc
  need_cmd curl
  local attempts=180
  local opened=0
  for _ in $(seq 1 "${attempts}"); do
    if nc -z "${HOST}" "${PORT}" >/dev/null 2>&1; then
      opened=1
      break
    fi
    sleep 1
  done
  if [ "${opened}" -ne 1 ]; then
    echo "[start] Server did not open ${HOST}:${PORT} within ${attempts}s. Check logs: ${LOG_FILE}" >&2
    return 1
  fi

  # Port open does not guarantee model readiness. Wait for /health.
  local ready=0
  for _ in $(seq 1 "${attempts}"); do
    if curl -fsS "http://${HOST}:${PORT}/health" >/dev/null 2>&1; then
      ready=1
      break
    fi
    if ! server_running; then
      echo "[start] llama-server exited before becoming ready. Check logs: ${LOG_FILE}" >&2
      return 1
    fi
    sleep 1
  done
  if [ "${ready}" -ne 1 ]; then
    echo "[start] Server did not become ready at http://${HOST}:${PORT}/health within ${attempts}s. Check logs: ${LOG_FILE}" >&2
    return 1
  fi
}

stop_server() {
  if ! server_running; then
    echo "[stop] llama-server not running"
    rm -f "${PID_FILE}" >/dev/null 2>&1 || true
    return 0
  fi
  local pid
  pid="$(cat "${PID_FILE}")"
  echo "[stop] Stopping llama-server (pid=${pid})..."
  kill "${pid}" >/dev/null 2>&1 || true
  rm -f "${PID_FILE}" >/dev/null 2>&1 || true
}

test_server() {
  local url="http://${HOST}:${PORT}/v1/chat/completions"
  echo "[test] POST ${url}"
  python3 - "${url}" <<'PY'
import json
import sys
import urllib.request

url = sys.argv[1]
payload={
  "model": "local",
  "messages": [{"role":"user","content":"Merhaba! Bu bir baglanti testi. Tek cumleyle yanit ver."}],
  "temperature": 0.2,
  "max_tokens": 256,
}
req=urllib.request.Request(url, data=json.dumps(payload).encode("utf-8"), headers={"Content-Type":"application/json"})
try:
  with urllib.request.urlopen(req, timeout=15) as r:
    data=json.load(r)
  message=(data.get("choices") or [{}])[0].get("message",{})
  content=str(message.get("content","") or "").strip()
  reasoning=str(message.get("reasoning_content","") or "").strip()
  sample=content if content else reasoning
  ok=bool(sample)
  source="content" if content else ("reasoning_content" if reasoning else "")
  print(json.dumps({"ok": ok, "source": source, "sample": sample[:120]}, ensure_ascii=False))
  sys.exit(0 if ok else 2)
except Exception as e:
  print(json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False))
  sys.exit(1)
PY
}

status() {
  echo "MODEL_ID  : ${MODEL_ID}"
  echo "HF_DIR    : ${HF_DIR}"
  echo "GGUF_DIR  : ${GGUF_DIR}"
  if [ -d "${GGUF_DIR}" ]; then
    ls -1 "${GGUF_DIR}"/*.gguf 2>/dev/null | sed 's/^/GGUF      : /' || true
  fi
  echo "Q_GGUF    : ${Q_GGUF}"
  echo "ENDPOINT  : http://${HOST}:${PORT}"
  if server_running; then
    echo "STATUS    : running (pid=$(cat "${PID_FILE}"))"
  else
    echo "STATUS    : stopped"
  fi
}

cmd="${1:-run}"
case "${cmd}" in
  -h|--help|help)
    usage
    exit 0
    ;;
  setup)
    ensure_hf_model
    convert_to_gguf
    # quantize is optional; BASE_OUTTYPE=q8_0 already works. To quantize further, set ALLOW_REQUANTIZE=1 if needed.
    quantize_gguf || true
    ;;
  start)
    start_server
    ;;
  stop)
    stop_server
    ;;
  status)
    status
    ;;
  test)
    test_server
    ;;
  run)
    ensure_hf_model
    convert_to_gguf
    quantize_gguf || true
    start_server
    test_server
    ;;
  *)
    echo "Unknown command: ${cmd}" >&2
    usage
    exit 2
    ;;
esac
