# DESIGN_LOCK — Upgrading Existing HOST to `GLOWRIVIA-HOST` (v1 Candidate)

> **Repository Status:** Built inside existing `glow-ecosystem/GLOW-META-ASSURANCE-HOST` (`sandbox` branch on top of `main` `9189be2cd4dd0dcd3f77268783eb1ab5657671a6`). **No new repository created.** GitHub repository rename to `GLOWRIVIA-HOST` stays **HOLD** until independent Kit QC + Hya QA PASS and dependency/path migration checklist below is cleared.
> **Commercial Mode:** `GLOW_BILLING_ENABLED=false` (pilot only; zero live billing, zero public exposure, zero self-granted reviewer/cost/release authority).

---

## 1. Architectural Separation (Shared Gateway/UI vs Per-Product Adapters)

```text
Browser / API / MCP Caller
   │
   ▼
Shared Public Gateway Core (`src/server.mjs`, `src/config.mjs`, `src/crypto.mjs`, `src/redaction.mjs`, `src/core_proxy.mjs`)
   ├── Public Single-Source Catalog (`GET /api/v1/catalog` -> `contracts/glowrivia_product_catalog_v1.json`, zero internal upstream leaks)
   ├── Unified Auth / Host-Only Cookie + CSRF / Authenticated Ingress Proxy / 3-Surface Rate Limits / K04 Egress Redaction
   └── Adapter Registry (`src/adapters/registry.mjs` — NEVER grants permissions or overrides Private Core authority)
         ├── Active Adapter: `src/adapters/glow_code_adapter.mjs` (`POST /api/v1/glow-code/jobs`)
         ├── Active Adapter: `src/adapters/ai_assurance_adapter.mjs` (`POST /api/v1/ai-assurance/engagements`, `/api/v1/criteria-packs`, K02 self-label guard)
         ├── Unconnected Products (`godfather_capability`, `post_production`, `video`, `web`, `audio`, `animation`, `education`) -> Fail-Closed `501 PRODUCT_NOT_CONNECTED`
         └── Internal-Only (`auto`) -> Fail-Closed `403 INTERNAL_ONLY_PRODUCT` (never exposed as runnable public tool)
```

### UI Modular Split (`public/`, Vanilla ES Modules, `0` npm deps, strict CSP `script-src 'self'`)
- `public/index.html` + `public/app.css` + `public/app.js`: Shared Glowrivia.io shell, SPA navigation (`Trang chủ`, `Sản phẩm`, per-tool pages `#/tools/<slug>`, `Jobs & Reports`, `Đăng nhập`), unified session/CSRF controller, and truthful plan/quota rendering (`ENFORCED` `daily_job_limit` / `max_concurrent_jobs` separated from `PROPOSED_NOT_ENFORCED` monthly/retention/price/cost).
- `public/modules/catalog_view.js`: Renders Homepage, `AI Platform` + `Production` directory, `Auto` internal-only policy notice, and locked status pages for unconnected tools exclusively from `GET /api/v1/catalog`.
- `public/modules/glow_code_view.js`: Dedicated Glow Code workspace reading its 4 frozen `v01` domains (`video-factory`, `saas-api-auth`, `fintech-ledger`, `data-etl`) strictly from the single-source catalog.
- `public/modules/ai_assurance_view.js`: Dedicated AI Assurance (`K00–K07`) workspace with dynamic frozen K03 criteria packs, K02 Ed25519 receipt submission, and K06 retest drawer.

---

## 2. Truthful Capability Matrix (`ENFORCED` vs `NOT_CONNECTED` vs `INTERNAL_ONLY`)

| Product | Category | Status | Executable on Glowrivia Host v1 | Notes |
| :--- | :--- | :--- | :---: | :--- |
| **Glow Code** | AI Platform | `ACTIVE_ENFORCED` | **Yes** (Core authz) | 4 frozen `v01` domains; `workspace` = `CAPABILITY_GAP`; C7 forbids promoting provider `$0` to total cost |
| **GLOW AI Assurance** | AI Platform | `ACTIVE_ENFORCED` | **Yes** (Core authz) | `K00–K07`, 2 frozen K03 packs, Ed25519 K02 (fixture blocked, legacy non-promoted) |
| **Godfather Capability** | AI Platform | `NOT_CONNECTED` | **No (`501`)** | Runs locally via plugin/MCP; not exposed via public gateway |
| **Hậu Kỳ** | Production | `NOT_CONNECTED` | **No (`501`)** | Dedicated status page only; execute locked |
| **Video** | Production | `NOT_CONNECTED` | **No (`501`)** | Separate factory track (`AS-09` pending) |
| **Web** | Production | `NOT_CONNECTED` | **No (`501`)** | Separate factory track (`AS-09` pending) |
| **Audio** | Production | `NOT_CONNECTED` | **No (`501`)** | Separate factory track not connected |
| **Animation** | Production | `NOT_CONNECTED` | **No (`501`)** | 3D studio track not connected |
| **Education** | Production | `NOT_CONNECTED` | **No (`501`)** | Academy track not connected |
| **Auto** | Internal | `INTERNAL_ONLY` | **No (`403`)** | Internal workstation automation only; never public |

---

## 3. Pre-Rename Dependency, Path, Manifest & Regression Checklist (Before Renaming GitHub Repo)

Do **NOT** rename `glow-ecosystem/GLOW-META-ASSURANCE-HOST` to `glow-ecosystem/GLOWRIVIA-HOST` until all items below are cleared after Kit QC + Hya QA PASS:
1. **`PUBLIC_EXPORT_MANIFEST.json` & `scripts/verify_public_boundary.mjs`:** Exact file allowlist parity (`0` undeclared files, `0` npm deps, `billing_enabled=false`, `0` upstream/internal path/secret leaks).
2. **Health & Staging Backward Compatibility:** `src/server.mjs` emits `platform_host: "glowrivia-host"` while retaining `host_service: "glow-meta-assurance-host"` so `ops/deploy_staging.sh`, `ops/smoke_verify.mjs`, and `tests/host_e2e.test.mjs` remain `100%` green without breaking existing health checks.
3. **Systemd / Caddy / Live Loopback Isolation:** Live loopback pilot services (`glow-meta-assurance-core`, `glow-meta-assurance-host`) and `/opt/glow-meta-assurance-host` templates are untouched in v1; rename/cutover requires a separate Founder R4 ops grant.
4. **Cross-Repo References:** Update git remote URLs, local worktree metadata, Core docs (`README.md`, `api_server.py` docstring), and `FACTORY_REGISTRY.json` R4 audience slug (`glowrivia-host`) in a controlled post-acceptance rename step.
