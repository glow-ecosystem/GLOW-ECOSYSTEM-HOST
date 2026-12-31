# GLOW-META-ASSURANCE-HOST Commercial Deployment, Operations & Rollback Runbook

## 1. Architecture & Public/Private Boundary
- **Public HOST (`glow-ecosystem/GLOW-META-ASSURANCE-HOST`):** Stateless Node.js >= 24 stdlib gateway & Web UI (`0` external npm dependencies). Terminates HTTPS via reverse proxy, serves the unified **Glow Code** + **AI Assurance** UI, REST API (`/api/v1/*`), and MCP JSON-RPC 2.0 (`/mcp/v1`), enforces CSRF/cookies/redaction, and forwards authenticated calls to Private Core over HMAC-SHA256 signed requests.
- **Private Core (`glow-ecosystem/GLOW-META-ASSURANCE-FACTORY`):** Strictly private Python >= 3.11 service bound to `127.0.0.1:8788` (or private mTLS tunnel). Owns SQLite WAL durable queue & tenant/account/entitlement store, default-deny tenant workspace enforcement, Linux kernel **cgroup v2 + bubblewrap + prlimit + process-group** OS sandbox (`cgroupv2+bwrap+prlimit+killpg`), Core-owned trust pins/registries, signed K02 verification, and separate Glow Code / AI Assurance F001 replay continuity ledgers/checkpoints.
- **Billing Gate:** `GLOW_BILLING_ENABLED=false` is hard-locked across public config, UI, and plan catalog until explicit Founder commercial activation sign-off.

## 2. Prerequisites (Linux Production Host)
1. **Node.js >= 24** (`node -v`), **Python >= 3.11** (`python3 --version`), **git**, **openssl**, **bubblewrap (`bwrap`)**, **util-linux (`prlimit`)**, and **systemd user cgroup v2** (`systemd-run --user --scope`).
2. Dedicated non-root users:
   - `glow-gmaf` (Private Core + isolated sandbox worker execution; run `sudo loginctl enable-linger glow-gmaf` so user cgroup v2 scopes are active at boot).
   - `glow-host` (Public HOST gateway; runs under `NoNewPrivileges=yes`, `ProtectSystem=strict`, `PrivateTmp=yes`).
3. Two separate git checkouts (e.g., `/opt/glow-meta-assurance-factory` private and `/opt/glow-meta-assurance-host` public).
4. Separate out-of-band F001 signing keys/registries and independent cross-device checkpoint directories for **Glow Code** vs **AI Assurance** (private signing keys NEVER live on the HOST or in git).

## 3. Pre-Flight Public Boundary & Exact Secrets Setup
```bash
npm run verify:boundary
```
Generate strong runtime secrets outside git (mode `0600`, NEVER echoed to logs or committed to git):
- **`/etc/glow-gmaf/core.env`** (see `ops/core.env.example` — loaded by `glow-meta-assurance-core.service`, together with `Environment=PYTHONPATH=/opt/glow-meta-assurance-factory/src`):
  ```bash
  GMAF_SERVICE_SECRET="<64-hex-shared-service-secret>"
  GMAF_TOKEN_SECRET="<64-hex-core-session-token-secret>"
  ```
- **`/etc/glow-gmaf/host.env`** (see `.env.example` — loaded by `glow-meta-assurance-host.service`):
  ```bash
  GMAF_CORE_URL=http://127.0.0.1:8788
  GLOW_HOST_SESSION_SECRET="<64-hex-host-cookie-secret>"
  GLOW_CORE_SERVICE_SECRET="<exact-same-64-hex-as-GMAF_SERVICE_SECRET>"
  GLOW_HOST_COOKIE_SECURE=true
  GLOW_BILLING_ENABLED=false
  ```
*(Note: Private Core CLI accepts `GMAF_SERVICE_SECRET`/`GMAF_TOKEN_SECRET` canonically and also supports the runbook aliases `GLOW_CORE_SERVICE_SECRET`/`GLOW_CORE_TOKEN_SECRET` when used exclusively; conflicting primary + alias values fail closed with `rc=2` without printing secret material.)*

## 4. Production Deployment (Stable HTTPS Domain + Reboot-Safe systemd + Monitoring)
**Stable Domain Policy:** NEVER expose ephemeral random `trycloudflare.com` URLs as a commercial or ongoing pilot address. Use EITHER:
- **Option A — Caddy v2 TLS 1.3 Reverse Proxy (`ops/Caddyfile.example`):** Uses valid Caddy v2 syntax (`tls { protocols tls1.3 }`) proxying `https://<founder-approved-domain>` -> `127.0.0.1:8792` (`health_interval 30s`).
- **Option B — Named Persistent Cloudflare Tunnel (`ops/cloudflared-config.example.yml`):** Binds a dedicated named tunnel UUID and DNS CNAME (`assurance.example.com` -> `http://127.0.0.1:8792`).

### Install Services, Backup Timer & Health Monitor (Only After Explicit Founder Authorization)
1. Copy and adapt templates:
   - `ops/systemd/glow-meta-assurance-core.service.example` -> `/etc/systemd/system/glow-meta-assurance-core.service` (includes `Environment=PYTHONPATH=/opt/glow-meta-assurance-factory/src`)
   - `ops/systemd/glow-meta-assurance-host.service.example` -> `/etc/systemd/system/glow-meta-assurance-host.service` (binds `127.0.0.1:8792`, `GLOW_HOST_HEALTH_RPM=30`)
   - `ops/systemd/glow-meta-assurance-backup.{service,timer}.example` -> daily online SQLite WAL backup + integrity check
   - `ops/systemd/glow-meta-assurance-healthcheck.{service,timer}.example` -> 5-minute automated health monitor
   - `ops/Caddyfile.example` -> `/etc/caddy/Caddyfile` (or `ops/cloudflared-config.example.yml` -> `/etc/cloudflared/config.yml`).
2. Enable unattended reboot survival & start services (requires Founder `sudo` approval):
   ```bash
   sudo loginctl enable-linger glow-gmaf
   sudo systemctl daemon-reload
   sudo systemctl enable --now \
     glow-meta-assurance-core.service \
     glow-meta-assurance-host.service \
     glow-meta-assurance-backup.timer \
     glow-meta-assurance-healthcheck.timer
   ```
3. Run live post-deploy smoke verification:
   ```bash
   GLOW_SMOKE_URL=https://assurance.example.com npm run smoke
   ```
   Verifies HTTP `200`, security headers (`X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, strict CSP), `core_reachable: true`, **`sandbox_ready: true`** (backed by Core's single-flight TTL probe cache — default 15s OK / 5s failure — and per-IP rate limiting `GLOW_HOST_HEALTH_RPM=30` returning `429` on abuse, with ZERO internal probe/path details leaked publicly), `billing_enabled: false`, and unauthenticated `/api/v1/me` -> `401`.
4. **Reboot Survival Verification:** After a controlled reboot, confirm `systemctl is-active glow-meta-assurance-core glow-meta-assurance-host`, `systemctl list-timers 'glow-meta-assurance-*'`, and `npm run smoke` all return green with prior SQLite WAL job history intact.

## 5. One-Command Staging Launch
```bash
GMAF_PRIVATE_ROOT=/path/to/private/gmaf \
GMAF_DATA_DIR=/var/lib/glow-gmaf-staging \
./ops/deploy_staging.sh
```
Add `SMOKE_ONLY=1` for automated CI/staging smoke checks.

## 6. Monitoring, Health & Alerting
- **Liveness & Dependency Health:** Poll `GET /api/v1/health` every 15s (returns `200` when Core + SQLite WAL + OS sandbox are ready; `503` fail-closed when Private Core is unreachable).
- **Journals:** `journalctl -u glow-meta-assurance-core -u glow-meta-assurance-host -f` (secrets and host paths are scrubbed before reaching HOST responses).
- **Key Metrics to Watch:** `GET /api/v1/usage` (tenant daily/concurrency quota), SQLite WAL file size, worker lease-recovery count, `STALE_WORKER_WRITE_REJECTED` audit events, and cgroup OOM/output-cap job rejections.

## 7. Common-Cut Backup, Version Cutover & Rollback Procedure
### Writer-Drained Common-Cut Backup & Integrity Check
Never restore `gmaf_ops.sqlite3` alone once `db_state_meta` common-cut anti-rollback is active. Use `ops/backup_and_rollback.sh` to coordinate DB + nonce ledgers + cross-device checkpoints + HMAC anchor:
```bash
./ops/backup_and_rollback.sh backup-common-cut \
  --db /var/lib/glow-gmaf/gmaf_ops.sqlite3 \
  --ledger-dir /var/lib/glow-gmaf/ledgers \
  --checkpoint-dir /var/lib/glow-gmaf-checkpoints \
  --anchor-file /var/lib/glow-gmaf-anchor/anchor.json \
  --anchor-key-file /etc/glow-gmaf/anchor_hmac.key \
  --out-dir /var/backups/glow-gmaf
./ops/backup_and_rollback.sh verify-common-cut --bundle-dir /var/backups/glow-gmaf/common-cut-<UTC>
./ops/backup_and_rollback.sh verify-live-common-cut \
  --db /var/lib/glow-gmaf/gmaf_ops.sqlite3 \
  --ledger-dir /var/lib/glow-gmaf/ledgers \
  --checkpoint-dir /var/lib/glow-gmaf-checkpoints \
  --anchor-file /var/lib/glow-gmaf-anchor/anchor.json \
  --anchor-key-file /etc/glow-gmaf/anchor_hmac.key
```
*(Legacy single-DB `backup`/`verify` commands remain solely for pre-upgrade cold snapshots of legacy schema DBs that do not yet have `db_state_meta`.)*

### Zero-Surprise Version Cutover (Legacy Main -> Common-Cut Candidate) & Rollback
1. Record exact running git SHAs of Core & HOST and verify host disk headroom (`>= 15%` free on root and data volumes).
2. Stop live services (`systemctl stop glow-meta-assurance-host glow-meta-assurance-core`) and take a verified pre-upgrade cold DB snapshot (`./ops/backup_and_rollback.sh backup ...` + `verify ...`) plus read-only copies of all live ledgers and checkpoints.
3. Update `/opt/glow-meta-assurance-factory` and `/opt/glow-meta-assurance-host` to the Founder-approved `main` SHAs; run `npm run verify:boundary`.
4. Start `glow-meta-assurance-core` (which idempotently adds `db_state_meta` + 24 DML triggers while preserving 100% of existing jobs, publications, `reviewer_receipts`, `usage_events`, `audit_events`, tenants, accounts, and sessions), then start `glow-meta-assurance-host`.
5. Immediately take the first post-upgrade `backup-common-cut` (initializing the independent HMAC anchor), run `verify-common-cut`, `verify-live-common-cut`, and `npm run smoke`.
6. **Controlled Rollback (if cutover fails before external traffic):**
   ```bash
   systemctl stop glow-meta-assurance-host glow-meta-assurance-core
   git -C /opt/glow-meta-assurance-factory checkout <previous_sha>
   git -C /opt/glow-meta-assurance-host checkout <previous_sha>
   ./ops/backup_and_rollback.sh restore --db /var/lib/glow-gmaf/gmaf_ops.sqlite3 --backup <verified_pre_upgrade_backup>
   systemctl start glow-meta-assurance-core glow-meta-assurance-host
   npm run smoke
   ```
   *(Never roll back a live post-cutover DB across active consumed F001 nonces; restore only via `restore-common-cut` / `recover-common-cut` or controlled epoch recovery.)*

## 8. Customer Onboarding, Plan Activation & Billing Gate
1. **Provision Tenant & Workspace Root (Private Core):** Every tenant starts default-deny (`allowed_roots: []`). Provision an isolated non-overlapping `0700` absolute directory owned by `glow-gmaf` and assign one plan from `PLAN_CATALOG.json` (enforced limits: `daily_job_limit` & `max_concurrent_jobs`; `monthly_job_quota` & `retention_days` are `PROPOSED_NOT_ENFORCED`):
   - `free_trial` (Glow Code + AI Assurance, `10` jobs/day, `2` concurrent)
   - `pilot_combined` (Glow Code + AI Assurance, `40` jobs/day, `4` concurrent)
   - `glow_code_pro` (Glow Code only, `200` jobs/day, `8` concurrent)
   - `ai_assurance_pro` (AI Assurance only, `100` jobs/day, `6` concurrent)
   - `assurance_suite_bundle` (Glow Code + AI Assurance, `500` jobs/day, `12` concurrent)
2. **Create Accounts & Roles:** Assign `customer`, `reviewer` (enroll Ed25519 public key in Private Core `reviewer_registry` for K02 / Glow Code review), or `issuer` (out-of-band F001 admission submitter).
3. **Usage & Billing Enablement Preconditions:** Usage metering (`usage_events`, 1 row per job `UNIQUE(job_id)`) is active while `GLOW_BILLING_ENABLED=false` (`provider_api_cost_usd = 0.0` only with offline receipt; `total_cost_usd = UNKNOWN`). Live payment collection MUST remain OFF until:
   - Founder signs off commercial pricing, refund/SLA terms, and payment adapter provider;
   - Legal/tax invoice records and payment webhook idempotency tests are independently audited.

## 9. Single-Host Capacity Envelope (Honest Measured Limits)
Single-host SQLite WAL + 3 cgroup-isolated workers is designed for bounded pilot/commercial workloads — **not** unbounded multi-thousand-tenant scale.
- **Per-Job Kernel Ceilings (`cgroupv2+bwrap+prlimit+killpg`):** Whole-job `MemoryMax` = 512 MiB (`MemorySwapMax=0`, `OOMPolicy=kill`), `TasksMax` = 32, `CPUQuota` = 100%, `/tmp` tmpfs `--size` = 16 MiB, combined Core `stdout+stderr` cap = 256 KiB, wall timeout = 30s default.
- **Measured Staging Burst (Single Host: 12 vCPU, 30.5 GiB RAM, 3 Workers, 2 Tenants, 2 Products):** `7/7` concurrent jobs completed with `0` duplicates and `0` lost jobs in **`1,562 ms`** (**p50 = `1,069 ms`**, **p95 = `1,477 ms`**, throughput **`4.48 jobs/sec`**) under full `cgroupv2+bwrap+prlimit+killpg` kernel isolation.
- **Recommended Single-Host Envelope:** Up to `3–6` concurrent workers (`~3–6 jobs/sec` small/medium targets, `<= 15` queued burst depth across pilot tenants). Above that envelope, do **not** oversubscribe single-host SQLite/CPU; scale out via the trigger below.
- **Scale-Out Trigger:** When sustained concurrency exceeds single-host worker saturation (p95 queue wait > 30s or > 15 concurrent active jobs across tenants), migrate behind the existing `DurableOpsStore` / `WorkerPool` interface to PostgreSQL + dedicated remote worker nodes without changing the public HOST/REST/MCP contract.

## 10. Founder Release Gate Checklist (Human Sign-Off Required)
Before merging `sandbox -> main` and cutting over live hosting, Founder (`Bòo`) must explicitly approve:
1. Independent auditor (`Hya`) verdict >= 80/80, `P0 = 0`, `P1 = 0` on exact sandbox SHAs of both repos.
2. Production domain/TLS certificate and hosting target cutover (`GLOW-META-ASSURANCE-FACTORY` + `GLOW-META-ASSURANCE-HOST` `sandbox -> main`).
3. Designated independent F001 Issuer identities & public-key fingerprints (Glow Code + AI Assurance) and cross-device checkpoint storage paths.
4. Explicit decision to keep `GLOW_BILLING_ENABLED=false` for pilot launch (or separate authorization for commercial billing activation).
