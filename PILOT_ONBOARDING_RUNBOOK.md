# GLOW Meta Assurance — Invited Free-Pilot Onboarding Runbook

> **Audience:** Pilot Operations & Invited Pilot Customers (`Glow Code` + `AI Assurance`)
> **Commercial Mode:** `GLOW_BILLING_ENABLED=false` (Invite-Only Free Pilot — zero live charges; pricing remains proposed only)
> **Authority Law:** `GOVERNANCE > FACTORY_CONTROL > PROCESS_PLANE + CAPABILITY_PLANE`

---

## 1. Pre-Onboarding Operational Preconditions (Fail-Closed Checklist)

Before provisioning any invited pilot customer tenant, verify every item:

1. **Non-Overlapping Tenant Workspace Isolation:**
   - Every tenant receives its own dedicated directory root (e.g. `/var/lib/glow-gmaf/workspaces/<tenant_id>/`).
   - Core (`DurableOpsStore.create_tenant`) enforces **strict non-overlapping roots**: identical, parent, or nested roots across distinct tenants are rejected fail-closed (`TENANT_WORKSPACE_ROOT_OVERLAP`).
   - Empty `allowed_roots` is default-deny (`403 WORKSPACE_NOT_PROVISIONED`).
2. **Git-Tracked Snapshot Hygiene & Disk-Space Guardrails:**
   - Both Glow Code and AI Assurance copy **ONLY git-tracked files (`git ls-files -z`)**, automatically ignoring `.gitignore`d/untracked files, rejecting forbidden secret filenames (`.env`, `*.pem`, `*.key`, `id_rsa`, `credentials.json`), and enforcing pre-copy file/byte budgets from the tenant's plan (`free_trial`: `200` files / `8 MiB`).
   - Monitor host root and runtime disk utilization (`df -h`); keep at least `15%` free headroom before admitting additional pilot tenants.
3. **Authenticated HTTPS Ingress (No Spoofable Proxy Headers):**
   - `GLOW-META-ASSURANCE-HOST` binds strictly to `127.0.0.1:8792` and **ignores all client IP headers by default**.
   - Configure `GLOW_HOST_TRUSTED_PROXIES=127.0.0.1,::1`, `GLOW_HOST_INGRESS_PROXY_SECRET=<>=32-byte-secret>`, `GLOW_HOST_TRUSTED_CLIENT_IP_HEADER=cf-connecting-ip` (Cloudflare Tunnel) or `x-real-ip` (Caddy v2), and `GLOW_HOST_COOKIE_SECURE=true`.
   - At Cloudflare Edge, configure a Transform Rule that **overwrites** `X-GLOW-Ingress-Auth` with the ingress secret and forwards the edge-verified `CF-Connecting-IP`; rate limits apply to `/api/v1/health`, `/api/v1/auth/{login,refresh}`, and job submission/recheck/MCP surfaces.
   - Cookies remain strictly **host-only** (no `Domain=` attribute), `HttpOnly`, `SameSite=Strict`, `Secure`, with per-host `GLOW_HOST_SESSION_SECRET`.
4. **Scoped Identity & Full-Chain Revocation (`RFC 8707`):**
   - Access tokens bind `aud` (`urn:glow:factory:meta-assurance`), `tid`, `sub`, `sid`, `products`, and `scope`.
   - Replaying an already-rotated refresh token immediately revokes the **entire session chain** for that account (`REFRESH_REUSE_FULL_CHAIN_REVOKED`).
5. **Key Custody & Out-of-Band Signing (Before External Pilot Customers):**
   - F001 Issuer and K02/Glow-Code Independent Reviewer private keys MUST remain strictly out-of-band on an offline signing machine or isolated signing UID/host — NEVER inside the web/worker service UID, git repos, or `trust_config.json`.
   - Maintain a documented key revocation & epoch-recovery runbook (`recover-nonce-epoch` / setting `status: "revoked"` in `reviewer_registry` or `registry_doc` + Core reload).

---

## 2. Invited Customer Provisioning Flow (`free_trial` Plan)

1. Create an isolated workspace directory owned by the Core service user (`0700`) with zero overlap against any other tenant.
2. Provision the tenant on plan `free_trial` (`10` jobs/day, `2` concurrent jobs, `200` files / `8 MiB` snapshot cap, `0 USD`, `billing_enabled=false`) and separate role accounts:
   - `customer`: submit, read, recheck/retest within own tenant only (`403` on reviewer/issuer endpoints).
   - `reviewer` (independent, distinct account & Ed25519 key enrolled in `reviewer_registry`): signs `gmaf-k02-reviewer-receipt-v1` (AI Assurance) or `gmaf-glow-code-review-receipt-v1` (Glow Code).
   - `issuer` (independent out-of-band Ed25519 key): signs scoped F001 admissions (`task_release_<domain>` vs `ai_assurance_audit_<domain>`).
3. Deliver login URL (`https://<approved-domain>`) and onboarding instructions out-of-band; never send credentials via public channels or git.

---

## 3. Common-Cut Backup & Anti-Replay Restore Discipline

Never restore SQLite `gmaf_ops.sqlite3` alone without its paired cross-NVMe nonce ledgers and checkpoints (a DB-only or stale-cut restore must never resurrect a consumed F001 nonce):

```bash
# Atomic writer-drained common-cut backup (DB + all ledgers + all checkpoints + independent anti-rollback anchor)
./ops/backup_and_rollback.sh backup-common-cut \
  --db /var/lib/glow-gmaf/gmaf_ops.sqlite3 \
  --ledger-dir /var/lib/glow-gmaf/ledgers \
  --checkpoint-dir /var/lib/glow-gmaf-checkpoints \
  --anchor-file /var/lib/glow-gmaf-anchor/anti_rollback_anchor.json \
  --out-dir /var/backups/glow-gmaf

# Verify bundle manifest SHA-256, DB integrity_check/watermark, and ledger<->checkpoint parity
./ops/backup_and_rollback.sh verify-common-cut \
  --bundle-dir /var/backups/glow-gmaf/common-cut-YYYYMMDDTHHMMSSZ

# Audit live DB + ledgers + checkpoints + anchor + restore-journal cleanliness
./ops/backup_and_rollback.sh verify-live-common-cut \
  --db /var/lib/glow-gmaf/gmaf_ops.sqlite3 \
  --ledger-dir /var/lib/glow-gmaf/ledgers \
  --checkpoint-dir /var/lib/glow-gmaf-checkpoints \
  --anchor-file /var/lib/glow-gmaf-anchor/anti_rollback_anchor.json

# Atomic journaled 3-store restore (FAILS CLOSED on missing/corrupt/diverged store, same-seq head fork, DB rollback, or nonce rollback)
./ops/backup_and_rollback.sh restore-common-cut \
  --db /var/lib/glow-gmaf/gmaf_ops.sqlite3 \
  --ledger-dir /var/lib/glow-gmaf/ledgers \
  --checkpoint-dir /var/lib/glow-gmaf-checkpoints \
  --anchor-file /var/lib/glow-gmaf-anchor/anti_rollback_anchor.json \
  --bundle-dir /var/backups/glow-gmaf/common-cut-YYYYMMDDTHHMMSSZ

# Controlled crash/missing-store recovery from a trusted non-regressing cut (never rolls back DB or nonces)
./ops/backup_and_rollback.sh recover-common-cut \
  --db /var/lib/glow-gmaf/gmaf_ops.sqlite3 \
  --ledger-dir /var/lib/glow-gmaf/ledgers \
  --checkpoint-dir /var/lib/glow-gmaf-checkpoints \
  --anchor-file /var/lib/glow-gmaf-anchor/anti_rollback_anchor.json \
  --bundle-dir /var/backups/glow-gmaf/common-cut-YYYYMMDDTHHMMSSZ
```

---

## 4. Honest Claim Boundaries Communicated to Pilot Customers

- Automated Glow Code / AI Assurance runs without an enrolled Ed25519 independent reviewer receipt return **`HOLD`** (never self-certifying `PASS` or `INDEPENDENT_AUDIT`).
- Passing Glow Code never transfers verdicts or admissions to AI Assurance (and vice versa).
- Pilot access is **free and invite-only** (`GLOW_BILLING_ENABLED=false`) and does not constitute external regulatory certification (ISO/SOC2).
