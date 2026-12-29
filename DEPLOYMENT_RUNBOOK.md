# GLOW-META-ASSURANCE-HOST One-Shot Deployment Runbook

## Prerequisites
- Linux host with **Node.js >= 24** and **Python >= 3.11** (for the separate private GMAF Core process).
- Two distinct repositories:
  1. **Private Core:** `glow-ecosystem/GLOW-META-ASSURANCE-FACTORY` (kept strictly private, never exposed directly to the public internet).
  2. **Public HOST:** `glow-ecosystem/GLOW-META-ASSURANCE-HOST` (this repository).
- Independent out-of-band F001 issuer public keys/registries for Glow Code and AI Assurance release admissions (private keys NEVER placed on the HOST server or in git).

## 1. Verify Public Boundary Before Starting
```bash
npm run verify:boundary
```

## 2. Generate Ephemeral or Production Secrets (Outside Git)
```bash
export GLOW_HOST_SESSION_SECRET="$(node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))")"
export GLOW_CORE_SERVICE_SECRET="$(node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))")"
export GLOW_CORE_TOKEN_SECRET="$(node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))")"
export GLOW_BILLING_ENABLED="false"
```

## 3. One-Command Staging Launch & Smoke Check
```bash
GMAF_PRIVATE_ROOT=/path/to/private/gmaf \
GMAF_DATA_DIR=/var/lib/glow-gmaf-staging \
./ops/deploy_staging.sh
```
This script:
1. Runs `npm run verify:boundary` (fails closed on any leak or unauthorized file).
2. Starts the private GMAF Core API on `127.0.0.1:8788` backed by a durable SQLite WAL store + worker pool.
3. Starts the public GLOW HOST server on `127.0.0.1:8790` connected to the private Core via HMAC-SHA256 service signing.
4. Verifies `GET /api/v1/health`, `GET /api/v1/plans`, and Web UI `/` return `200 OK`.

## 4. Production Cutover Checklist (Requires Explicit Founder Release Approval)
1. Terminate TLS 1.3 at your reverse proxy (Caddy/Nginx/Cloudflare) or configure `GLOW_HOST_TLS_CERT` + `GLOW_HOST_TLS_KEY` and set `GLOW_HOST_COOKIE_SECURE=true`.
2. Bind Private Core strictly to `127.0.0.1` or an encrypted private tunnel/mTLS interface.
3. Provision real organizations/accounts via Private Core CLI (never use staging demo passwords).
4. Pin separate cross-device continuity checkpoint paths and independent F001 issuer registries for Glow Code and AI Assurance.
5. Keep `GLOW_BILLING_ENABLED=false` until Founder signs off commercial payment activation.
6. Confirm zero rollback regressions after restart (`systemctl restart` / SQLite WAL backup verification).
