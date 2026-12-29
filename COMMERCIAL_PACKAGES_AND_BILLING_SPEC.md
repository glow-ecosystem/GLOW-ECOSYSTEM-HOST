# GLOW Meta Assurance Commercial Packages, Entitlements & Billing Decision Spec

**Status:** `FOUNDER_PRICING_DECISION_DRAFT` · **`GLOW_BILLING_ENABLED=false` (Hard-Locked Until Explicit Founder Authorization)**

## 1. Proposed Service Tiers & Entitlement Matrix (For Founder Pricing Approval)

| Plan ID | Target Customer | Products Included | Daily Job Cap | Concurrent Cap | Snapshot Cap | Retention | Reports & Entrypoints | F001 / K02 Governance | Proposed List Price (USD/mo) |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :--- | :--- | :---: |
| **`free_trial`** | Self-serve trial & evaluation teams | `glow_code` + `ai_assurance` | `10` / day | `2` | 200 files / 8 MiB | 14 days | Web UI, REST, MCP, JSON/MD/SARIF | Automated probes + recheck (no prod release admission) | **`$0`** *(Founder Pilot)* |
| **`pilot_combined`** | Invited design-partner pilot teams | `glow_code` + `ai_assurance` | `40` / day | `4` | 400 files / 16 MiB | 30 days | Web UI, REST, MCP, JSON/MD/SARIF | Full K02 signed reviewer + scoped F001 admission | **`$0`** *(Pilot MOU)* |
| **`glow_code_pro`** | Engineering teams shipping verified code | `glow_code` only | `200` / day | `8` | 1,000 files / 32 MiB | 90 days | Web UI, REST, MCP, SARIF 2.1.0, CI bridge | Separate Glow Code F001 issuer + cross-device replay ledger | **`$99`** *(proposed)* |
| **`ai_assurance_pro`** | AI / agent / factory teams needing K00–K07 audits | `ai_assurance` only | `100` / day | `6` | 1,500 files / 64 MiB | 180 days | Web UI, REST, MCP, K00–K07 dossier & K06 retest | Enrolled K02 Ed25519 reviewer + dedicated AI F001 scope | **`$249`** *(proposed)* |
| **`assurance_suite_bundle`** | Full-stack software + AI organizations | `glow_code` + `ai_assurance` | `500` / day | `12` | 2,500 files / 128 MiB | 365 days | Unified Console + API + MCP + dedicated WAL backup SLA | Dual isolated F001 namespaces (Glow Code ≠ AI Assurance) | **`$319`** *(proposed)* |

*Note: Enterprise custom tiers (dedicated worker nodes, PostgreSQL cluster, HSM-backed F001 issuer, SSO/OIDC) are quoted separately once single-host pilot demand validates scale-out.*

## 2. Server-Enforced Entitlement & Metering Guarantees
- **Tenant & Product Isolation:** Every job and download enforces verified principal `tenant_id`, `role`, and `products` entitlement on Private Core (`403 PRODUCT_NOT_ENTITLED` if a `glow_code_pro` tenant calls AI Assurance; `404` on any cross-tenant job/report/recheck).
- **Single-Once Metering:** `usage_events` enforces `UNIQUE(job_id)` inside the atomic SQLite `BEGIN IMMEDIATE` enqueue transaction so worker retries, lease recovery, and idempotency replays NEVER double-count customer usage.
- **Account Lifecycle Controls:** `revoke_account`, `set_account_status`, session expiry/refresh rotation, and immediate logout (`401`) are enforced server-side.

## 3. Recommended Payment Mechanism & Activation Gate (`BillingAdapter`)
All commercial collection sits strictly behind the swappable `BillingAdapter` interface (currently locked to `DisabledBillingAdapter`):
1. **Phase A — Pilot & Free Trial (Current):** `GLOW_BILLING_ENABLED=false`. Track real job consumption and compute cost estimates via `GET /api/v1/usage` without charging cards or consuming external paid AI credits.
2. **Phase B — B2B Manual Invoice / Bank Transfer (Vietnam & Global):** Activate `pilot_combined` / `assurance_suite_bundle` upgrades via signed Founder/ops plan provisioning after manual bank transfer / VietQR / invoice settlement — zero payment-SDK lock-in.
3. **Phase C — Automated Self-Serve Checkout (Optional, Post-Founder Approval):** Plug in Stripe (global cards/subscriptions) and/or VietQR/SePay webhook adapter behind `BillingAdapter` with idempotent webhook verification (`webhook_event_id` unique table), automatic downgrade to read-only on past-due, and explicit legal/refund/tax invoice compliance.

## 4. Mandatory Preconditions Before Flipping `GLOW_BILLING_ENABLED=true`
1. Founder (`Bòo`) approves final tier pricing, quotas, Terms of Service, Privacy Policy, and refund/SLA terms.
2. Independent audit passes webhook signature verification, idempotency, and downgrade/cancellation flows (`P0/P1 = 0`).
3. Production stable HTTPS domain + automated backup/monitoring + cross-host continuity checkpoint are live.
