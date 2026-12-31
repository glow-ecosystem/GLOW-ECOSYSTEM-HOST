# GLOW Meta Assurance Commercial Packages, Entitlements & Billing Decision Spec

**Status:** `FOUNDER_PRICING_DECISION_DRAFT` · **`GLOW_BILLING_ENABLED=false` (Hard-Locked Until Explicit Founder Authorization)**

## 1. Core vs HOST Enforcement Reconciliation (Honest Boundary)

| Catalog Attribute | Current Runtime Enforcement State | Evidence / Exact Behavior |
| :--- | :--- | :--- |
| **`products` entitlement** (`glow_code` / `ai_assurance`) | **`ENFORCED_IN_CORE`** | `403 PRODUCT_NOT_ENTITLED` enforced on Private Core per tenant/account. |
| **`daily_job_limit`** | **`ENFORCED_IN_CORE`** | Atomic SQLite `BEGIN IMMEDIATE` check (`429 DAILY_QUOTA_EXCEEDED`). |
| **`max_concurrent_jobs`** | **`ENFORCED_IN_CORE`** | Atomic SQLite `BEGIN IMMEDIATE` check (`429 CONCURRENCY_QUOTA_EXCEEDED`). |
| **Pre-copy tracked snapshot caps** | **`ENFORCED_FIXED_BY_PRODUCT`** *(per-plan override is **`PROPOSED / NOT_ENFORCED`**)* | Runtime adapters enforce `400 files / 16 MiB` (`glow_code`) and `1,500 files / 64 MiB` (`ai_assurance`) before copying any file; per-plan cap differentiation requires wiring `plan.max_snapshot_*` in worker dispatch in a future authorized slice. |
| **`monthly_job_quota`** | **`PROPOSED / NOT_ENFORCED`** | Not enforced in SQLite yet; published strictly as proposed catalog guidance. |
| **`retention_days`** | **`PROPOSED / NOT_ENFORCED`** | No automated purge/TTL reaper is enabled yet; end-of-pilot data handling is Ops-assisted. |
| **`free_trial` admission restriction** | **`POLICY_ONLY / NOT_ENFORCED_BY_PLAN`** | F001 admission is gated by enrolled `issuer` role/entitlement & out-of-band Ed25519 signature, not by plan tier alone. |
| **List pricing & unit cost** | **`PROPOSED / NOT_ENFORCED`** | `GLOW_BILLING_ENABLED=false`. `provider_api_cost_usd = 0.0` ONLY with local offline receipt; `total_cost_usd = UNKNOWN` (compute/ops/reviewer cost not calibrated; internal `estimated_unit_cost_usd_millicents` is an uncalibrated local metering counter only). |

## 2. Proposed Service Tiers & Entitlement Matrix (For Founder Pricing Approval)

| Plan ID | Target Customer | Products (`ENFORCED`) | Daily Cap (`ENFORCED`) | Concurrent Cap (`ENFORCED`) | Proposed Snapshot Cap (`PROPOSED / NOT_ENFORCED` per-plan) | Proposed Retention (`PROPOSED / NOT_ENFORCED`) | Reports & Entrypoints (`ENFORCED`) | Governance (`ENFORCED` by Role/Key) | Proposed List Price (`PROPOSED / NOT_ENFORCED`) |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :--- | :--- | :---: |
| **`free_trial`** | Invited evaluation teams | `glow_code` + `ai_assurance` | `10` / day | `2` | 200 files / 8 MiB *(fixed runtime default active)* | 14 days | Web UI, REST, MCP, JSON/MD/SARIF | Automated probes + recheck (no issuer key provisioned for trial tenants) | **`$0`** *(Founder Pilot)* |
| **`pilot_combined`** | Invited design-partner pilot teams | `glow_code` + `ai_assurance` | `40` / day | `4` | 400 files / 16 MiB *(fixed runtime default active)* | 30 days | Web UI, REST, MCP, JSON/MD/SARIF | Full K02 signed reviewer + scoped F001 admission | **`$0`** *(Pilot MOU)* |
| **`glow_code_pro`** | Engineering teams shipping verified code | `glow_code` only | `200` / day | `8` | 1,000 files / 32 MiB *(proposed)* | 90 days | Web UI, REST, MCP, SARIF 2.1.0, CI bridge | Separate Glow Code F001 issuer + cross-device replay ledger | **`$99`** *(proposed)* |
| **`ai_assurance_pro`** | AI / agent / factory teams needing K00–K07 audits | `ai_assurance` only | `100` / day | `6` | 1,500 files / 64 MiB *(proposed)* | 180 days | Web UI, REST, MCP, K00–K07 dossier & K06 retest | Enrolled K02 Ed25519 reviewer + dedicated AI F001 scope | **`$249`** *(proposed)* |
| **`assurance_suite_bundle`** | Full-stack software + AI organizations | `glow_code` + `ai_assurance` | `500` / day | `12` | 2,500 files / 128 MiB *(proposed)* | 365 days | Unified Console + API + MCP + common-cut WAL backup | Dual isolated F001 namespaces (Glow Code != AI Assurance) | **`$319`** *(proposed)* |

*Note: Enterprise custom tiers (dedicated worker nodes, PostgreSQL cluster, HSM-backed F001 issuer, SSO/OIDC) are quoted separately once single-host pilot demand validates scale-out.*

## 3. Server-Enforced Entitlement & Metering Guarantees
- **Tenant & Product Isolation:** Every job and download enforces verified principal `tenant_id`, `role`, and `products` entitlement on Private Core (`403 PRODUCT_NOT_ENTITLED` if a `glow_code_pro` tenant calls AI Assurance; `404` on any cross-tenant job/report/recheck).
- **Single-Once Metering:** `usage_events` enforces `UNIQUE(job_id)` inside the atomic SQLite `BEGIN IMMEDIATE` enqueue transaction so worker retries, lease recovery, and idempotency replays NEVER double-count customer usage.
- **Account Lifecycle Controls:** `revoke_account`, `set_account_status`, session expiry/refresh rotation (with full-chain revocation on refresh replay), and immediate logout (`401`) are enforced server-side.

## 4. Recommended Payment Mechanism & Activation Gate (`BillingAdapter`)
All commercial collection sits strictly behind the swappable `BillingAdapter` interface (currently locked to `DisabledBillingAdapter`):
1. **Phase A — Pilot & Free Trial (Current):** `GLOW_BILLING_ENABLED=false`. Track real job consumption via `GET /api/v1/usage` without charging cards or consuming external paid AI credits (`provider_api_cost_usd = 0.0` with offline receipt; `total_cost_usd = UNKNOWN`).
2. **Phase B — B2B Manual Invoice / Bank Transfer (Vietnam & Global):** Activate upgraded tiers via signed Founder/ops provisioning after manual bank transfer / invoice settlement — zero payment-SDK lock-in.
3. **Phase C — Automated Self-Serve Checkout (Optional, Post-Founder Approval):** Plug in an external payment webhook adapter behind `BillingAdapter` with idempotent webhook verification (`webhook_event_id` unique table), automatic downgrade to read-only on past-due, and explicit legal/refund/tax invoice compliance.

## 5. Mandatory Preconditions Before Flipping `GLOW_BILLING_ENABLED=true`
1. Founder (`Bòo`) approves final tier pricing, enforced quotas (including monthly/retention enforcement if promised), Terms of Service, Privacy Policy, and refund/SLA terms.
2. Independent audit passes webhook signature verification, idempotency, and downgrade/cancellation flows (`P0/P1 = 0`).
3. Production stable HTTPS domain + automated common-cut backup/monitoring + cross-host continuity checkpoint + host disk headroom (`>= 15%` free) are live.
