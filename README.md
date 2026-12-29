# GLOW Meta Assurance HOST (`GLOW-META-ASSURANCE-HOST`)

Public, zero-dependency **Node.js 24** Web UI & API/MCP Gateway for **GLOW Meta Assurance Factory (GMAF)** — unifying **Glow Code** and **AI Assurance** behind a single GLOW account, tenant isolation, plan/quota enforcement, and signed private-core communication.

## Architecture (GLOW HOST Hybrid Formula v1 Candidate)

```text
Customer (Browser / CLI / MCP Client)
        │  HTTPS (Edge TLS) + HttpOnly Session / Bearer Token + CSRF
        ▼
GLOW-META-ASSURANCE-HOST (Public Repo · Node 24 stdlib · 0 npm deps)
        │  Private Loopback / mTLS · HMAC-SHA256 Signed · Egress Redacted
        ▼
GLOW-META-ASSURANCE-FACTORY (Private Core · SQLite WAL Queue & Workers)
        ├── Glow Code Core (Frozen Audited Gate + Bridge v1.2.0 + F001)
        └── AI Assurance Engine (K00–K07 Real Probes + K02 Reviewer + Scoped F001)
```

## Security & Commercial Readiness Highlights
- **Zero External Dependencies:** Runs purely on Node.js `>=24` built-ins (`node:http`, `node:https`, `node:crypto`, `node:fs`, `node:test`). Zero `node_modules` supply-chain surface.
- **Public Boundary Guarantee:** Contains zero private factory core code, zero private keys, zero internal paths, and zero customer evidence (`npm run verify:boundary` fails closed).
- **Unified GLOW Identity:** `Account -> Organization/Tenant -> Role -> Entitlement -> Plan/Quota`. Never trusts client-supplied `tenant_id`.
- **Safe Commercialization:** Plan catalog, usage metering, and quota caps (`429`) are live; payment collection is hard-locked to `GLOW_BILLING_ENABLED=false` until Founder release approval.

## Quick Verification
```bash
npm run verify:boundary
GMAF_PRIVATE_ROOT=/path/to/private/gmaf npm test
```

See [SECURITY_BOUNDARY.md](./SECURITY_BOUNDARY.md) and [DEPLOYMENT_RUNBOOK.md](./DEPLOYMENT_RUNBOOK.md) for deployment instructions.
