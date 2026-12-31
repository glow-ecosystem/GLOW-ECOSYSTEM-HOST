# DESIGN_LOCK — Glowrivia.io Ecosystem HOST (`glow-ecosystem/GLOW-ECOSYSTEM-HOST`)

> **Canonical Repository:** `glow-ecosystem/GLOW-ECOSYSTEM-HOST` (immutable GitHub Repo ID `1411525405`, renamed from `glow-ecosystem/GLOW-META-ASSURANCE-HOST`; `default_branch=main`, ruleset `30976534` `protect-main-no-force-no-delete`; baseline `8bae916b305831f4c57b891cfafcb2f3c30d9ac6`).
> **Runtime Identity Lock (`ID2`):** Preserves `platform_host: "glowrivia-host"` and backward-compatible `host_service: "glow-meta-assurance-host"` (zero service rename, zero live directory mutation, zero Core changes).
> **Commercial Mode:** `GLOW_BILLING_ENABLED=false` (pilot only; zero live billing, zero public exposure, zero self-granted reviewer/cost/release authority).

---

## 1. Architectural Separation (Glowrivia Ecosystem HOST vs Dedicated Video & Studio HOSTs)

```text
Browser / API / MCP Caller
   │
   ▼
Glowrivia.io Ecosystem HOST (`glow-ecosystem/GLOW-ECOSYSTEM-HOST`, Node 24 stdlib · 0 npm deps)
   ├── Shared Public Gateway Core (`src/server.mjs`, `src/config.mjs`, `src/crypto.mjs`, `src/redaction.mjs`, `src/core_proxy.mjs`)
   ├── Public Single-Source Catalog (`GET /api/v1/catalog` -> `contracts/glowrivia_product_catalog_v1.json`, zero internal upstream leaks)
   ├── Unified Auth / Host-Only Cookie + CSRF / Authenticated Ingress Proxy / 3-Surface Rate Limits / K04 Egress Redaction
   └── Adapter Registry (`src/adapters/registry.mjs` — NEVER grants permissions or overrides Private Core authority)
         ├── Direct Core Adapters (Glowrivia-executable):
         │     ├── `src/adapters/glow_code_adapter.mjs` (`POST /api/v1/glow-code/jobs`)
         │     └── `src/adapters/ai_assurance_adapter.mjs` (`POST /api/v1/ai-assurance/engagements`, `/api/v1/criteria-packs`, K02 guard)
         ├── Dedicated HOST Directory Only (ZERO direct adapter, ZERO execute button, ZERO unconfirmed external link):
         │     ├── `SEPARATE_STUDIO_HOST` (GLOW Studio: `Hậu Kỳ Một Chạm`, `Audio Factory`, `Animation Factory`) -> Fail-Closed `501 DEDICATED_HOST_NO_DIRECT_ADAPTER`
         │     └── `SEPARATE_VIDEO_HOST` (`glow-ecosystem/GLOW-VIDEO-HOST` · Video calls Studio via internal contract) -> Fail-Closed `501 DEDICATED_HOST_NO_DIRECT_ADAPTER`
         ├── Unconnected Ecosystem Products (`godfather_capability`, `web`, `education`) -> Fail-Closed `501 PRODUCT_NOT_CONNECTED`
         └── Internal-Only (`auto` — single core: independent Glowrivia path + Studio internal MCP) -> Fail-Closed `403 INTERNAL_ONLY_PRODUCT`
```

### UI Modular Split (`public/`, Vanilla ES Modules, `0` npm deps, strict CSP `script-src 'self'`)
- `public/index.html` + `public/app.css` + `public/app.js`: Shared Glowrivia.io shell, SPA navigation (`Trang chủ`, `Danh mục sản phẩm`, per-tool pages `#/tools/<slug>`, `Jobs & Reports`, `Đăng nhập`), unified session/CSRF controller, and truthful plan/quota rendering (`ENFORCED` `daily_job_limit` / `max_concurrent_jobs` separated from `PROPOSED_NOT_ENFORCED` monthly/retention/price/cost).
- `public/modules/catalog_view.js`: Renders Homepage (3 ecosystem pillars: `AI Platform`, `GLOW Studio`, `Production`), full directory, dedicated-HOST directory detail views (zero execute button; external links rendered **only** when `domain_confirmed === true && external_url`), and locked status views for `NOT_CONNECTED` tools exclusively from minimal public `GET /api/v1/catalog` (`internal_only_policy`, `auto`, and internal repo/adapter metadata stay strictly server-side/contract-only and are NEVER projected into public catalog API or UI).
- `public/modules/glow_code_view.js`: Dedicated Glow Code workspace reading its 4 frozen `v01` domains (`video-factory`, `saas-api-auth`, `fintech-ledger`, `data-etl`) strictly from the single-source catalog.
- `public/modules/ai_assurance_view.js`: Dedicated AI Assurance (`K00–K07`) workspace with dynamic frozen K03 criteria packs, K02 Ed25519 receipt submission, and K06 retest drawer.

---

## 2. Truthful Ecosystem Matrix (`ACTIVE_ENFORCED` vs `DEDICATED_HOST_DIRECTORY_ONLY` vs `NOT_CONNECTED` vs `INTERNAL_ONLY`)

| Product | Category | Hosting Plane | Status | Executable on Glowrivia | Notes |
| :--- | :--- | :--- | :--- | :---: | :--- |
| **Glow Code** | AI Platform | `GLOWRIVIA_ECOSYSTEM_HOST` | `ACTIVE_ENFORCED` | **Yes** (Core authz) | 4 frozen `v01` domains; `workspace`/HOST = `CAPABILITY_GAP`; C7 forbids promoting provider `$0` to total cost |
| **GLOW AI Assurance** | AI Platform | `GLOWRIVIA_ECOSYSTEM_HOST` | `ACTIVE_ENFORCED` | **Yes** (Core authz) | `K00–K07`, 2 frozen K03 packs, Ed25519 K02 (fixture blocked, legacy non-promoted) |
| **Godfather Capability** | AI Platform | `GLOWRIVIA_ECOSYSTEM_HOST` | `NOT_CONNECTED` | **No (`501`)** | Runs locally via plugin/MCP; not exposed via public gateway |
| **Hậu Kỳ Một Chạm** | GLOW Studio | `SEPARATE_STUDIO_HOST` | `DEDICATED_HOST_DIRECTORY_ONLY` | **No (`501`)** | Separate Studio HOST; Video calls via internal contract; no direct Glowrivia adapter/link (`domain_confirmed=false`) |
| **Audio Factory** | GLOW Studio | `SEPARATE_STUDIO_HOST` | `DEDICATED_HOST_DIRECTORY_ONLY` | **No (`501`)** | Separate Studio HOST; Video calls via internal contract; no direct Glowrivia adapter/link (`domain_confirmed=false`) |
| **Animation Factory** | GLOW Studio | `SEPARATE_STUDIO_HOST` | `DEDICATED_HOST_DIRECTORY_ONLY` | **No (`501`)** | Separate Studio HOST; Video calls via internal contract; no direct Glowrivia adapter/link (`domain_confirmed=false`) |
| **Video** | Production | `SEPARATE_VIDEO_HOST` | `DEDICATED_HOST_DIRECTORY_ONLY` | **No (`501`)** | Dedicated `glow-ecosystem/GLOW-VIDEO-HOST`; keeps own execution, auth, state & lifecycle (`domain_confirmed=false`) |
| **Web** | Production | `GLOWRIVIA_ECOSYSTEM_HOST` | `NOT_CONNECTED` | **No (`501`)** | Separate factory track (`AS-09` pending) |
| **Education** | Production | `GLOWRIVIA_ECOSYSTEM_HOST` | `NOT_CONNECTED` | **No (`501`)** | Academy track not connected |
| **Glow Auto** | Internal | Single Core (Glowrivia independent + Studio internal MCP) | `INTERNAL_ONLY` | **No (`403`)** | Kept `INTERNAL_ONLY` until separate independent acceptance; never public |

---

## 3. Post-Rename Boundary & Cross-Owner Sync Rules

1. **`PUBLIC_EXPORT_MANIFEST.json` & `scripts/verify_public_boundary.mjs`:** Exact `42`-file allowlist parity (`0` undeclared files, `0` npm deps, `billing_enabled=false`, `canonical_repository == manifest.repository`, zero direct adapters or unconfirmed external URLs on dedicated Studio/Video HOST entries, `auto` strictly absent from public `products[]`).
2. **Runtime & Staging Compatibility (`ID2`):** `src/server.mjs` emits `canonical_repository: "glow-ecosystem/GLOW-ECOSYSTEM-HOST"` while preserving `platform_host: "glowrivia-host"` and `host_service: "glow-meta-assurance-host"` so `ops/deploy_staging.sh`, `ops/smoke_verify.mjs`, and live pilot systemd units remain `100%` unaffected.
3. **Cross-Repo Ownership Boundary:** Workspace (`project-catalog.json`), Godfather (`FACTORY_REGISTRY.json`), Core (`GLOW-META-ASSURANCE-FACTORY` `ed3ae1ec`), `GLOW-VIDEO-HOST`, Studio, and Auto repos are strictly owned and synchronized separately — never cross-mutated by Ecosystem HOST slices.
