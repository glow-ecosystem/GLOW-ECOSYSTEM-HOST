#!/usr/bin/env node
/**
 * Fail-closed Public Boundary & Hygiene Verifier for GLOW-META-ASSURANCE-HOST.
 * Enforces:
 * 1. Exact allowlist parity with PUBLIC_EXPORT_MANIFEST.json (zero undeclared files).
 * 2. Zero external npm dependencies / node_modules.
 * 3. Zero private GMAF core code, private keys, live tokens, or hardcoded internal workstation paths.
 * 4. Billing hard-locked to false across public config and catalog.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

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
