# GLOW-ECOSYSTEM-HOST (Glowrivia.io) Security Boundary

`PUBLIC HOST != PRIVATE FACTORY CORE` · `GLOW-ECOSYSTEM-HOST != GLOW-VIDEO-HOST != GLOW STUDIO HOST`

## Architectural Law
This public repository contains **only** the public-safe customer UI, API/MCP gateway adapter, static commercial plan catalog, versioned contract schemas, boundary verifier, and staging integration tests.

## Strictly Permitted in This Public Repository
- Zero-dependency Node.js 24 standard-library HTTP/HTTPS gateway (`src/*.mjs`)
- Static Web UI (`public/*`) for unified Glow Code and AI Assurance workflows
- Versioned API/MCP contract definitions (`contracts/*.json`)
- Static non-secret plan catalog (`PLAN_CATALOG.json`, `billing_enabled: false`)
- Boundary verification & staging E2E test harness (`scripts/*`, `tests/*`, `ops/*`)

## Strictly Forbidden in This Public Repository
1. Private GMAF factory core source code (`coding-assurance/`, `src/gmaf/`, evaluators, criteria internals, private policies).
2. Private keys, `.pem` secrets, `.env` files, live API tokens, issuer credentials, or service HMAC secrets.
3. Absolute internal workstation or server filesystem paths, internal network maps, or raw unredacted customer evidence.
4. Direct database/ledger access or bypass of Private Core authentication/entitlement checks.
5. Unapproved live payment collection or external billable provider calls (`GLOW_BILLING_ENABLED=false` hard-locked until explicit Founder authorization).

## Trust & Authorization Invariants
- Every client identity and `tenant_id` is derived exclusively from verified Private Core session/bearer tokens; client-supplied `tenant_id` fields are never trusted.
- Every gateway-to-core request is signed with `X-GLOW-Service-Timestamp` + `X-GLOW-Service-Signature` (HMAC-SHA256) and carries CSRF validation for cookie-authenticated mutations.
- All gateway responses pass through `src/redaction.mjs` before leaving the public boundary.
- Automated boundary verification (`npm run verify:boundary`) fails closed on any undeclared file or forbidden pattern.
