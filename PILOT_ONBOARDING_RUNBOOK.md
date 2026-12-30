# GLOW Meta Assurance — Invited Free-Pilot Readiness & Founder Decision Pack

> **Products Covered:** **Glow Code** (Builder Coding Assurance — frozen core `v1.2.0`) + **AI Assurance** (Independent QC/QA Evaluator `K00–K07`) served via one unified Public HOST (`GLOW-META-ASSURANCE-HOST`).
> **Commercial Mode:** `GLOW_BILLING_ENABLED=false` (Invite-Only Free Pilot — zero live charges; pricing remains proposed only).
> **Authority Law:** `GOVERNANCE > FACTORY_CONTROL > PROCESS_PLANE + CAPABILITY_PLANE`.

---

## 1. Operational vs Founder-Approval Boundary (Single Decision Summary)

| Layer / Capability | Current Status | Owner | Action Required |
| :--- | :--- | :--- | :--- |
| Private Core (`Glow Code` + `AI Assurance`, SQLite WAL + `db_state_meta` triggers, fenced CAS queue, `cgroupv2+bwrap+prlimit+killpg`, trusted unittest harness + host static AST oracle, 5-state dual-mode AST mutation, pinned rubric) | **READY ON SANDBOX** (`216/216` `-B` & `-O -B`, `FROZEN_CODE_DIFF=0`) | AGY Builder -> Hya/Kit QC | Independent Hya/Kit audit on exact `sandbox` SHA |
| Public HOST (`Node >= 24` stdlib, `0` npm deps, unified Web UI / REST / MCP `/mcp/v1`, authenticated ingress proxy trust, 3-surface rate limits, host-only `Secure` cookies, common-cut backup/restore/recovery) | **READY ON SANDBOX** (`verify:boundary` `34` files `PASS`, live staging E2E `PASS`) | AGY Builder -> Hya/Kit QC | Independent Hya/Kit audit on exact `sandbox` SHA |
| Loopback Pilot Services (`glow-meta-assurance-core`, `glow-meta-assurance-host`, `http://127.0.0.1:8792`) | **OPERATIONAL ON LOOPBACK** (`billing_enabled=false`, `Linger=no`) | Ops | Sync to approved `main` ONLY after Founder release order |
| **Decision 1 — Fixed Commercial HTTPS Domain** | **PENDING FOUNDER (`Bòo`)** | Founder | Approve fixed domain (e.g., `assurance.<approved-domain>`) + Cloudflare Named Tunnel + Edge Transform Rule (`X-GLOW-Ingress-Auth`) |
| **Decision 2 — `sandbox -> main` Promotion (Core + HOST)** | **PENDING FOUNDER (`Bòo`)** | Founder | Authorize `sandbox -> main` release ONLY after Hya/Kit independent GO |
| **Decision 3 — Unattended Survival (`linger` + Timers + Key Custody)** | **PENDING FOUNDER (`Bòo`)** | Founder | Approve `sudo loginctl enable-linger`, enable daily backup & 5-min healthcheck timers, confirm offline/separate-UID signing custody & independent `--anchor-key-file` |
| **Decision 4 — Open Invite-Only Free HTTPS Pilot** | **PENDING FOUNDER (`Bòo`)** | Founder | Approve opening HTTPS for invited pilot group (`GLOW_BILLING_ENABLED=false`; live billing remains OFF until separate pricing sign-off) |

---

## 2. Separated Pilot Tenants & Trial Accounts

1. **Non-Overlapping Tenant Workspaces:** Every invited tenant receives an isolated `0700` directory root (e.g., `/var/lib/glow-gmaf/workspaces/<tenant_id>/`). Core (`DurableOpsStore.create_tenant`) rejects identical, parent, nested, or `/` roots (`TENANT_WORKSPACE_ROOT_OVERLAP`). Empty `allowed_roots` is default-deny (`403 WORKSPACE_NOT_PROVISIONED`).
2. **Role & Product Separation per Tenant:**
   - `customer`: submit, view history, download reports, and run linked recheck/retest strictly within own tenant (`403`/`404` across tenants; `403` on reviewer/issuer endpoints).
   - `reviewer`: enrolled independent account + Ed25519 public key in Core `reviewer_registry` (distinct from submitter). Signs `gmaf-glow-code-review-receipt-v1` (Glow Code) or `gmaf-k02-reviewer-receipt-v1` (AI Assurance). Cross-product receipt transfer is blocked fail-closed.
   - `issuer`: out-of-band independent Ed25519 authority (private key NEVER inside web/worker UID, git repos, or `trust_config.json`). Signs scoped F001 admissions (`task_release_<domain>` vs `ai_assurance_audit_<domain>`).
3. **Scoped Sessions & Full-Chain Revocation (`RFC 8707`):** Tokens bind `aud` (`urn:glow:factory:meta-assurance`), `tid`, `sub`, `sid`, `products`, and `scope`. Refresh-token replay revokes the entire session chain (`REFRESH_REUSE_FULL_CHAIN_REVOKED`). Cookies are host-only (no `Domain=`), `HttpOnly`, `SameSite=Strict`, and `; Secure` under HTTPS.

---

## 3. Invited Customer Onboarding Flow (Both Products)

1. Provision isolated tenant directory (`0700`) and create tenant on plan `free_trial` (or `pilot_combined` for invited combined trials).
2. Provision separate `customer` and independent `reviewer` accounts; deliver login URL (`https://<approved-domain>`) and initial password out-of-band (never via git/logs/public chat).
3. **Glow Code Journey (Builder Coding Assurance):** Login -> submit git-tracked target repo + domain -> receive trusted-harness & dual-mode (`-B`/`-O -B`) 5-state mutation report (`SARIF 2.1.0` + Markdown) -> fix defects -> linked Re-Check -> independent Ed25519 review receipt -> out-of-band F001 admission.
4. **AI Assurance Journey (Independent QC/QA — Workspace First, Video/Web Next):** Login -> select criteria pack (`ai-workflow-governance-v1` or `glow-factory-assurance-v1`) -> immutable read-only `git ls-files -z` snapshot -> host-side AST/manifest probes + trusted harness -> independent Ed25519 K02 review -> remediate on isolated clone -> linked Retest -> F001 admission receipt handed to Operations/Assurance.

---

## 4. Service Scope, Trust Boundaries & Uncalibrated Criteria Policy

- **Glow Code Role:** Helps Builders construct and verify code cleanly (`BUILDER_CODING_ASSURANCE_NO_SCORE_TRANSFER_TO_AI_ASSURANCE`). Does NOT self-certify Glow Code itself and does NOT transfer scores/verdicts to AI Assurance.
- **AI Assurance Role:** Independent QC/QA evaluator using explicit rubrics, host-side non-importing static/manifest probes, and separate Ed25519 K02 reviewers.
- **Honest Execution Trust Ceiling:** Customer Python code runs inside OS isolation (`cgroupv2+bwrap+prlimit+killpg`) via Core's trusted harness, explicitly classified as **`CUSTOMER_IN_PROCESS_HARNESS_BOUNDED`** — **never** claimed as an absolute tamper-proof oracle for hostile customer code, and always corroborated by host-side zero-import static AST/manifest/frozen-gate oracles + independent K02 review.
- **Uncalibrated / Artistic Criteria:** When expanding packs to Video or Web (`AS-09`), any artistic, visual, UX, or domain-judgment criterion without a calibrated independent rubric MUST be recorded as **`UNKNOWN / NOT_CALIBRATED`** — never inferred from unit test pass counts.
- **Not External Certification:** Pilot reports do not constitute ISO/SOC2/regulatory certification.

---

## 5. Quotas, Measured Capacity & Honest Cost Accounting

- **Pilot Plan (`free_trial`):** `10` jobs/day, `2` concurrent jobs, `200` files / `8 MiB` pre-copy tracked snapshot cap, `GLOW_BILLING_ENABLED=false`.
- **Measured Single-Host Capacity Envelope (12 vCPU, 30.5 GiB RAM, 3 Workers, Real Dual-Mode AST Mutation):** `7/7` concurrent jobs, `0` duplicates, `0` lost, `~2.2s–3.8s` total burst (`p50 ~1.3s–2.1s`, `1.8–3.2 jobs/s`). Keep at least `15%` free disk headroom on host root and runtime/sandbox volumes before adding pilot tenants (limit pilot strictly to a small invited cohort whenever host disk utilization is near capacity).
- **Honest Cost Separation (`provider_api_cost_usd` != `total_cost_usd` != Free):**
  - `provider_api_cost_usd = 0.0` is recorded **ONLY** when accompanied by Core's deterministic offline measurement receipt (`provider_mode=LOCAL_OFFLINE_DETERMINISTIC`, `external_api_calls=0`, `measured=true`).
  - `total_cost_usd` (compute, electricity, storage, ops, human reviewer time) remains **`UNKNOWN`** (`free_is_not_assumed=true`) until explicitly metered — zero provider API cost is **never** equated with "free".

---

## 6. Support, Monitoring & Incident Response

- **Health Surface:** `/api/v1/health` (rate-limited `30 rpm/IP`, zero internal path leakage) returns `200 ok` ONLY when live cgroup v2 sandbox probe succeeds AND no incomplete restore journal / maintenance drain is active; otherwise fails closed **`503 HOLD`** (`SANDBOX_UNAVAILABLE` or `MAINTENANCE_OR_RECOVERY_HOLD`).
- **Rate Limits:** Per-verified-IP limits enforced on `/api/v1/health` (`429 HEALTH_RATE_LIMITED`), `/api/v1/auth/{login,refresh}` (`429 AUTH_RATE_LIMITED`), and job submit/recheck/MCP (`429 JOB_RATE_LIMITED`).
- **Emergency Containment:** Revoke compromised accounts/sessions immediately (`revoke_account` / refresh-reuse full-chain revocation); revoke compromised reviewer/issuer keys in `reviewer_registry` / `registry_doc` + execute `recover-nonce-epoch` if ledger/checkpoint continuity is affected.

---

## 7. Common-Cut Backup, Rollback & Crash-Safe Recovery

Never restore SQLite `gmaf_ops.sqlite3` alone. `ops/backup_and_rollback.sh` coordinates real writer drain (`<db>.maintenance_drain.json` -> Core `503` + `flock(LOCK_EX)` over `<db>.common_cut.lock` -> SQLite `wal_checkpoint(FULL)` + `BEGIN IMMEDIATE`), transactional DB business-state evolution proofs (`db_state_meta.state_rev` + `business_state_sha256` — preventing `COMPLETED -> QUEUED`, quota/role/publication rollback, or same-count row swaps), paired nonce ledgers/checkpoints, and a tamper-evident HMAC-protected independent anchor (`--anchor-file` + `--anchor-key-file`):

```bash
# 1. Writer-drained common-cut backup (DB proof + all ledgers + all checkpoints + HMAC anchor)
./ops/backup_and_rollback.sh backup-common-cut \
  --db /var/lib/glow-gmaf/gmaf_ops.sqlite3 \
  --ledger-dir /var/lib/glow-gmaf/ledgers \
  --checkpoint-dir /var/lib/glow-gmaf-checkpoints \
  --anchor-file /var/lib/glow-gmaf-anchor/anchor.json \
  --anchor-key-file /etc/glow-gmaf/anchor_hmac.key \
  --out-dir /var/backups/glow-gmaf

# 2. Verify bundle & live consistency (fails closed if journal incomplete, anchor missing/tampered, or stores diverged)
./ops/backup_and_rollback.sh verify-common-cut --bundle-dir /var/backups/glow-gmaf/common-cut-YYYYMMDDTHHMMSSZ
./ops/backup_and_rollback.sh verify-live-common-cut \
  --db /var/lib/glow-gmaf/gmaf_ops.sqlite3 \
  --ledger-dir /var/lib/glow-gmaf/ledgers \
  --checkpoint-dir /var/lib/glow-gmaf-checkpoints \
  --anchor-file /var/lib/glow-gmaf-anchor/anchor.json \
  --anchor-key-file /etc/glow-gmaf/anchor_hmac.key

# 3. Atomic journaled 3-store restore (preserves pre-restore DB+ledgers+checkpoints; blocks DB or nonce rollback)
./ops/backup_and_rollback.sh restore-common-cut \
  --db /var/lib/glow-gmaf/gmaf_ops.sqlite3 \
  --ledger-dir /var/lib/glow-gmaf/ledgers \
  --checkpoint-dir /var/lib/glow-gmaf-checkpoints \
  --anchor-file /var/lib/glow-gmaf-anchor/anchor.json \
  --anchor-key-file /etc/glow-gmaf/anchor_hmac.key \
  --bundle-dir /var/backups/glow-gmaf/common-cut-YYYYMMDDTHHMMSSZ

# 4. Controlled crash/missing-store recovery (blocks new jobs until full DB+ledger+checkpoint+anchor readback passes)
./ops/backup_and_rollback.sh recover-common-cut \
  --db /var/lib/glow-gmaf/gmaf_ops.sqlite3 \
  --ledger-dir /var/lib/glow-gmaf/ledgers \
  --checkpoint-dir /var/lib/glow-gmaf-checkpoints \
  --anchor-file /var/lib/glow-gmaf-anchor/anchor.json \
  --anchor-key-file /etc/glow-gmaf/anchor_hmac.key \
  --bundle-dir /var/backups/glow-gmaf/common-cut-YYYYMMDDTHHMMSSZ
```

---

## 8. Fixed HTTPS Ingress & Restart / Reboot Verification Checklist

1. **Fixed HTTPS Ingress (After Founder Approves Domain):**
   - Bind HOST strictly to `127.0.0.1:8792` and Core strictly to `127.0.0.1:8788`.
   - Use Named Cloudflare Tunnel (`ops/cloudflared-config.example.yml`) + Cloudflare Transform Rule overwriting `X-GLOW-Ingress-Auth` (`>= 32`-byte secret) and forwarding `CF-Connecting-IP`, OR Caddy v2 TLS 1.3 (`ops/Caddyfile.example`).
   - Set `GLOW_HOST_TRUSTED_PROXIES=127.0.0.1,::1`, `GLOW_HOST_INGRESS_PROXY_SECRET=<secret>`, `GLOW_HOST_COOKIE_SECURE=true`, `GLOW_BILLING_ENABLED=false`.
2. **Restart & Post-Reboot Verification (After `enable-linger` Approval):**
   - `systemctl --user restart glow-meta-assurance-core glow-meta-assurance-host`
   - Run `node ops/smoke_verify.mjs --url https://<approved-domain>` -> verify `200 ok`, `sandbox_ready: true`, `billing_enabled: false`, `Set-Cookie` contains `Secure` & no `Domain=`.
   - Run `verify-live-common-cut` -> verify `status: "OK"`.
   - Verify unauthenticated `X-Real-IP` / `CF-Connecting-IP` spoofing is ignored and 3-surface rate limits hold.
