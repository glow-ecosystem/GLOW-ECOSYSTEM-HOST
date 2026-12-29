#!/usr/bin/env bash
set -euo pipefail

# One-shot staging launcher for GLOW-META-ASSURANCE-HOST + Private GMAF Core.
# Zero hardcoded internal paths: supply GMAF_PRIVATE_ROOT and GMAF_DATA_DIR via env.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HOST_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

: "${GMAF_PRIVATE_ROOT:?Set GMAF_PRIVATE_ROOT to the local private GLOW-META-ASSURANCE-FACTORY checkout}"
GMAF_DATA_DIR="${GMAF_DATA_DIR:-$(mktemp -d -t glow-gmaf-staging-XXXXXX)}"
CORE_PORT="${GMAF_CORE_PORT:-8788}"
HOST_PORT="${GLOW_HOST_PORT:-8790}"

export GLOW_HOST_SESSION_SECRET="${GLOW_HOST_SESSION_SECRET:-$(node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))")}"
export GLOW_CORE_SERVICE_SECRET="${GLOW_CORE_SERVICE_SECRET:-$(node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))")}"
export GLOW_CORE_TOKEN_SECRET="${GLOW_CORE_TOKEN_SECRET:-$(node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))")}"
export GLOW_BILLING_ENABLED="false"

CORE_PID=""
HOST_PID=""
cleanup() {
  if [[ -n "${HOST_PID}" ]]; then
    kill "${HOST_PID}" 2>/dev/null || true
  fi
  if [[ -n "${CORE_PID}" ]]; then
    kill "${CORE_PID}" 2>/dev/null || true
  fi
}
trap cleanup EXIT INT TERM

echo "[1/4] Verifying public HOST boundary..."
node "${HOST_ROOT}/scripts/verify_public_boundary.mjs"

mkdir -p "${GMAF_DATA_DIR}"
DB_PATH="${GMAF_DATA_DIR}/gmaf_ops.sqlite3"

echo "[2/4] Starting Private GMAF Core API on 127.0.0.1:${CORE_PORT}..."
PYTHONPATH="${GMAF_PRIVATE_ROOT}/src" \
  GMAF_SERVICE_SECRET="${GLOW_CORE_SERVICE_SECRET}" \
  GMAF_TOKEN_SECRET="${GLOW_CORE_TOKEN_SECRET}" \
  python3 -B -m gmaf.service.cli \
  --gmaf-root "${GMAF_PRIVATE_ROOT}" \
  --db "${DB_PATH}" \
  --host 127.0.0.1 \
  --port "${CORE_PORT}" \
  --workers 3 \
  >"${GMAF_DATA_DIR}/core.log" 2>&1 &
CORE_PID=$!

for _ in $(seq 1 50); do
  if ! kill -0 "${CORE_PID}" 2>/dev/null; then
    echo "ERROR: Private GMAF Core exited early (check ${GMAF_DATA_DIR}/core.log)" >&2
    exit 1
  fi
  if node -e "fetch('http://127.0.0.1:${CORE_PORT}/api/v1/health').then(r=>process.exit(r.status?0:1)).catch(()=>process.exit(1))" 2>/dev/null; then
    break
  fi
  sleep 0.2
done

echo "[3/4] Starting Public GLOW HOST on 127.0.0.1:${HOST_PORT}..."
GLOW_HOST_BIND="127.0.0.1" \
  GLOW_HOST_PORT="${HOST_PORT}" \
  GMAF_CORE_URL="http://127.0.0.1:${CORE_PORT}" \
  node "${HOST_ROOT}/src/server.mjs" \
  >"${GMAF_DATA_DIR}/host.log" 2>&1 &
HOST_PID=$!

for _ in $(seq 1 50); do
  if ! kill -0 "${HOST_PID}" 2>/dev/null; then
    echo "ERROR: Public GLOW HOST exited early (port ${HOST_PORT} in use? check ${GMAF_DATA_DIR}/host.log)" >&2
    exit 1
  fi
  if node -e "fetch('http://127.0.0.1:${HOST_PORT}/api/v1/health').then(r=>r.json()).then(j=>process.exit(j.host_service==='glow-meta-assurance-host'&&j.core_reachable===true&&j.sandbox_ready===true?0:1)).catch(()=>process.exit(1))" 2>/dev/null; then
    break
  fi
  sleep 0.2
done

echo "[4/4] Running strict post-deploy smoke verifier..."
GLOW_SMOKE_URL="http://127.0.0.1:${HOST_PORT}" node "${HOST_ROOT}/ops/smoke_verify.mjs"
echo "Staging UI: http://127.0.0.1:${HOST_PORT}/ (Ctrl+C to stop)"

if [[ "${SMOKE_ONLY:-0}" == "1" ]]; then
  exit 0
fi
wait "${HOST_PID}"
