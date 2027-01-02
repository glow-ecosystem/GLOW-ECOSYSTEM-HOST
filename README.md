# Glowrivia.io Ecosystem HOST (`glow-ecosystem/GLOW-ECOSYSTEM-HOST`)

> **Developer/agent work entry (2027-01-02):** Read [AGENTS.md](AGENTS.md) and obtain the approved assignment before work. GitHub sandbox is the default; local/heavy tests and release/deploy require separate authorization. Report evidence through the approved project record, not chat alone. Public documentation must remain declassified.


Public, zero-dependency **Node.js 24** Web UI & API/MCP Gateway for **Glowrivia.io** (canonical repo `glow-ecosystem/GLOW-ECOSYSTEM-HOST`, Repo ID `1411525405`, formerly `glow-ecosystem/GLOW-META-ASSURANCE-HOST`; runtime identity `glowrivia-host` with backward-compatible service identity `glow-meta-assurance-host`) — serving Core-backed **Glow Code** and **GLOW AI Assurance** directly while presenting dedicated **GLOW Video HOST** (`GLOW-VIDEO-HOST`) and **GLOW Studio** (`Hậu Kỳ Một Chạm`, `Audio Factory`, `Animation Factory`) truthfully as separate-HOST ecosystem directory entries without direct adapters or unconfirmed external links.

## Architecture (GLOW HOST Hybrid Formula v1 Candidate)

```text
Customer (Browser / CLI / MCP Client)
        │  HTTPS (Edge TLS) + HttpOnly Session / Bearer Token + CSRF
        ▼
GLOW-ECOSYSTEM-HOST / Glowrivia.io (Public Repo · Node 24 stdlib · 0 npm deps)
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
