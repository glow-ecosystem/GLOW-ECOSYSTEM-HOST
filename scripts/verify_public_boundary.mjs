#!/usr/bin/env node
/**
 * Fail-closed Public Boundary & Hygiene Verifier for GLOW-ECOSYSTEM-HOST (Glowrivia.io).
 * Enforces:
 * 1. Exact allowlist parity with PUBLIC_EXPORT_MANIFEST.json (zero undeclared files).
 * 2. Zero external npm dependencies / node_modules.
 * 3. Zero private GMAF core code, private keys, live tokens, or hardcoded internal workstation paths.
 * 4. Billing hard-locked to false across public config and catalog.
 * 5. Single-source ecosystem catalog invariants: canonical repo identity, zero direct adapters or
 *    unconfirmed hardcoded links for Video/Studio dedicated HOSTs, and Auto strictly INTERNAL_ONLY.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadProductRegistry } from "../src/adapters/registry.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const manifestPath = path.join(ROOT, "PUBLIC_EXPORT_MANIFEST.json");
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
const allowedSet = new Set(manifest.allowed_files);

const findings = [];

function walk(dir, relBase = "") {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const files = [];
  for (const ent of entries) {
    if (ent.name === ".git") continue;
    const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
    const full = path.join(dir, ent.name);
    if (ent.isSymbolicLink()) {
      findings.push({ code: "SYMLINK_FORBIDDEN", path: rel, msg: "symlinks are forbidden in public repo" });
      continue;
    }
    if (ent.isDirectory()) {
      if (ent.name === "node_modules" || ent.name === "private-runtime" || ent.name === "runtime") {
        findings.push({ code: "FORBIDDEN_DIR", path: rel, msg: `forbidden directory ${ent.name}` });
        continue;
      }
      files.push(...walk(full, rel));
    } else if (ent.isFile()) {
      files.push(rel);
    }
  }
  return files;
}

const actualFiles = walk(ROOT).sort();
const actualSet = new Set(actualFiles);

for (const rel of actualFiles) {
  if (!allowedSet.has(rel)) {
    findings.push({ code: "UNDECLARED_PUBLIC_FILE", path: rel, msg: "file is not in PUBLIC_EXPORT_MANIFEST.json" });
  }
}
for (const rel of allowedSet) {
  if (!actualSet.has(rel)) {
    findings.push({ code: "MISSING_DECLARED_FILE", path: rel, msg: "declared public file missing on disk" });
  }
}

// Check package.json has 0 external dependencies
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
if (Object.keys(pkg.dependencies || {}).length > 0 || Object.keys(pkg.devDependencies || {}).length > 0) {
  findings.push({ code: "EXTERNAL_DEPS_FORBIDDEN", path: "package.json", msg: "public HOST must have 0 external npm deps" });
}

// Check PLAN_CATALOG billing_enabled == false
const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, "PLAN_CATALOG.json"), "utf8"));
if (catalog.billing_enabled !== false || (catalog.plans || []).some((p) => p.billing_enabled !== false)) {
  findings.push({ code: "BILLING_MUST_BE_DISABLED", path: "PLAN_CATALOG.json", msg: "billing_enabled must remain false" });
}

// Check single-source product catalog invariants (canonical repo, billing OFF, Studio/Video separation, Auto internal-only)
const productCatalog = JSON.parse(fs.readFileSync(path.join(ROOT, "contracts", "glowrivia_product_catalog_v1.json"), "utf8"));
if (productCatalog.platform?.canonical_repository !== manifest.repository) {
  findings.push({
    code: "CANONICAL_REPO_MISMATCH",
    path: "contracts/glowrivia_product_catalog_v1.json",
    msg: `catalog canonical_repository (${productCatalog.platform?.canonical_repository}) != manifest repository (${manifest.repository})`,
  });
}
if (productCatalog.platform?.billing_enabled !== false) {
  findings.push({
    code: "BILLING_MUST_BE_DISABLED",
    path: "contracts/glowrivia_product_catalog_v1.json",
    msg: "product catalog billing_enabled must remain false",
  });
}
const dedicatedPlanes = new Set(["SEPARATE_STUDIO_HOST", "SEPARATE_VIDEO_HOST"]);
for (const prod of productCatalog.products || []) {
  if (prod.product_id === "auto") {
    findings.push({
      code: "AUTO_MUST_BE_INTERNAL_ONLY",
      path: "contracts/glowrivia_product_catalog_v1.json",
      msg: "auto must never appear in public products[]",
    });
  }
  if (dedicatedPlanes.has(prod.hosting_plane)) {
    if (prod.executable === true || prod.adapter_id) {
      findings.push({
        code: "DEDICATED_HOST_DIRECT_ADAPTER_FORBIDDEN",
        path: "contracts/glowrivia_product_catalog_v1.json",
        msg: `${prod.product_id} (${prod.hosting_plane}) must not register direct adapter or executable=true on Glowrivia`,
      });
    }
    if (prod.domain_confirmed !== true && prod.external_url) {
      findings.push({
        code: "UNCONFIRMED_EXTERNAL_LINK_FORBIDDEN",
        path: "contracts/glowrivia_product_catalog_v1.json",
        msg: `${prod.product_id} has hardcoded external_url while domain_confirmed !== true`,
      });
    }
  }
}

// Verify live public catalog API projection omits internal_only_policy, Auto, and unnecessary internal metadata
const { publicCatalogPayload, resolveExecuteGuard } = loadProductRegistry();
if ("internal_only_policy" in publicCatalogPayload) {
  findings.push({
    code: "INTERNAL_POLICY_LEAKED_IN_PUBLIC_CATALOG",
    path: "src/adapters/registry.mjs",
    msg: "publicCatalogPayload must NOT expose internal_only_policy",
  });
}
for (const forbiddenPlatKey of ["canonical_repository", "repository_id", "compat_host_service"]) {
  if (forbiddenPlatKey in (publicCatalogPayload.platform || {})) {
    findings.push({
      code: "INTERNAL_PLATFORM_META_IN_PUBLIC_CATALOG",
      path: "src/adapters/registry.mjs",
      msg: `publicCatalogPayload.platform must NOT expose internal metadata key ${forbiddenPlatKey}`,
    });
  }
}
for (const pubProd of publicCatalogPayload.products || []) {
  for (const forbiddenProdKey of ["adapter_id", "external_host_repo", "studio_group"]) {
    if (forbiddenProdKey in pubProd) {
      findings.push({
        code: "INTERNAL_PRODUCT_META_IN_PUBLIC_CATALOG",
        path: "src/adapters/registry.mjs",
        msg: `publicCatalogPayload.products[${pubProd.product_id}] must NOT expose internal key ${forbiddenProdKey}`,
      });
    }
  }
}
const pubCatalogRaw = JSON.stringify(publicCatalogPayload);
if (/\binternal_only_policy\b|\binternal_only\b|\bglow auto\b|\bauto\b|glow-video-host|glow-ecosystem-host|glow-meta-assurance-host/i.test(pubCatalogRaw)) {
  findings.push({
    code: "INTERNAL_TERM_LEAKED_IN_PUBLIC_CATALOG",
    path: "src/adapters/registry.mjs",
    msg: "publicCatalogPayload contains forbidden internal policy/Auto/repo identifier strings",
  });
}
const autoGuard = resolveExecuteGuard("auto");
if (autoGuard.status !== 403 || autoGuard.body?.error_code !== "INTERNAL_ONLY_PRODUCT") {
  findings.push({
    code: "AUTO_INTERNAL_GUARD_BROKEN",
    path: "src/adapters/registry.mjs",
    msg: "server-side Auto internal-only guard must remain 403 INTERNAL_ONLY_PRODUCT",
  });
}

// Scan every public file for forbidden secrets, private keys, internal workstation paths, or core code leaks
const FORBIDDEN_PATTERNS = [
  ["PRIVATE_KEY_MATERIAL", /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/],
  ["LIVE_OPENAI_TOKEN", /\bsk-(?:proj-)?[A-Za-z0-9_-]{24,}\b/],
  ["LIVE_GITHUB_PAT", /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b/],
  ["HARDCODED_WORKSTATION_HOME", /\/home\/vernon\b/],
  ["HARDCODED_GLOW_ROOT", /\/glow\/(?:platform|factories|vault|sandbox)\b/],
  ["HARDCODED_GLOW_SANDBOX", /\/glow-sandbox\b/],
  ["PRIVATE_CORE_SYMBOL_LEAK", /\bGovernedAuthorityDecisionSource\b|\bf001_ops_cli\b/],
];

// Files that legitimately define the redaction regex itself
const REDACTION_EXEMPT = new Set(["src/redaction.mjs", "scripts/verify_public_boundary.mjs"]);

for (const rel of actualFiles) {
  if (REDACTION_EXEMPT.has(rel)) continue;
  const content = fs.readFileSync(path.join(ROOT, rel), "utf8");
  for (const [code, re] of FORBIDDEN_PATTERNS) {
    if (re.test(content)) {
      findings.push({ code, path: rel, msg: `forbidden pattern ${code} detected in public file` });
    }
  }
}

const report = {
  verdict: findings.length === 0 ? "PASS" : "FAIL",
  checked_files: actualFiles.length,
  external_dependencies: 0,
  billing_enabled: false,
  findings,
};
console.log(JSON.stringify(report, null, 2));
process.exit(findings.length === 0 ? 0 : 1);
