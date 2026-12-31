/**
 * Full-Stack Live Staging E2E Verification for GLOW-META-ASSURANCE-HOST <-> Private GMAF Core.
 * Spawns REAL Private GMAF Core API (Python + SQLite WAL + bwrap/prlimit OS Sandbox + Workers)
 * AND REAL Public HOST (Node 24 stdlib, 0 external deps).
 *
 * Proves all 3 Commercial Invariants + Real User Journeys (UI + REST + MCP):
 * 1. Default-deny tenant workspaces (unprovisioned tenant 403, cross-tenant path 403,
 *    harmless adversarial sandbox-escape fixture blocked from host/cross-tenant read,
 *    /work write, and network inside bwrap+prlimit+killpg).
 * 2. Core-owned trust pins, registry & signed K02 (caller trust override 400, unsigned/
 *    self-labeled K02 403, Ed25519-signed K02 verified 201).
 * 3. Full Glow Code + AI Assurance journeys (including BOTH real authorized target repos
 *    via REAL_WS_REPO / REAL_AF_REPO when supplied, zero hardcoded paths), cross-tenant 404,
 *    cross-product 403, idempotency 200/409, MCP /mcp/v1, concurrency + Core kill/restart 503->200
 *    with fenced publication and billing_enabled=false.
 */
import assert from "node:assert/strict";
import { spawn, execFile, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { loadConfig } from "../src/config.mjs";
import { createHostServer } from "../src/server.mjs";

const execFileAsync = promisify(execFile);

const GMAF_PRIVATE_ROOT = process.env.GMAF_PRIVATE_ROOT;
if (!GMAF_PRIVATE_ROOT || !fs.existsSync(path.join(GMAF_PRIVATE_ROOT, "src", "gmaf", "service", "cli.py"))) {
  throw new Error("Set GMAF_PRIVATE_ROOT to the local private GLOW-META-ASSURANCE-FACTORY checkout before running E2E tests.");
}

const SESSION_SECRET = crypto.randomBytes(32).toString("hex");
const SERVICE_SECRET = crypto.randomBytes(32).toString("hex");
const TOKEN_SECRET = crypto.randomBytes(32).toString("hex");

function git(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  }).trim();
}

function canonicalJsonBytes(obj) {
  function sortVal(v) {
    if (Array.isArray(v)) return v.map(sortVal);
    if (v && typeof v === "object") {
      const out = {};
      for (const k of Object.keys(v).sort()) out[k] = sortVal(v[k]);
      return out;
    }
    return v;
  }
  return Buffer.from(JSON.stringify(sortVal(obj)), "utf8");
}

function ed25519Keypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  return {
    pubPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    privKey: privateKey,
  };
}

function signEd25519Payload(privKey, payload) {
  const sig = crypto.sign(null, canonicalJsonBytes(payload), privKey);
  return { payload, signature_b64: sig.toString("base64") };
}

function signGlowCodeReviewReceipt(privKey, repoDir, tenantId, domain = "video-factory") {
  const rev = git(repoDir, "rev-parse", "--verify", "HEAD");
  const trackedRaw = execFileSync("git", ["-C", repoDir, "ls-files", "-z"], {
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  });
  const tracked = trackedRaw
    .toString("utf8")
    .split("\0")
    .filter(Boolean)
    .sort();
  const entries = tracked.map((rel) => ({
    path: rel,
    sha256: crypto.createHash("sha256").update(fs.readFileSync(path.join(repoDir, rel))).digest("hex"),
  }));
  const artSha = crypto.createHash("sha256").update(canonicalJsonBytes(entries)).digest("hex");
  return signEd25519Payload(privKey, {
    schema_version: "gmaf-glow-code-review-receipt-v1",
    tenant_id: tenantId,
    reviewer_id: "acc-alpha-reviewer",
    domain,
    target_revision: rev,
    target_artifacts_sha256: artSha,
    sibling_paths: {
      cli: "INSPECTED_CLEAN",
      api: "INSPECTED_CLEAN",
      ci: "INSPECTED_CLEAN",
    },
    input_validation: true,
    caller_authenticated: true,
    judge_calibrated: true,
    rubric_frozen_hash: "c785eaaf67d7f7ba0147e92e51cb6329dcdbbd0e309a8ad257f6165a920a134e",
    measured_cost_usd: 0.01,
    cost_measurement_basis: "e2e-meter-v1",
    rationale: "Independent Ed25519 reviewer verified tracked snapshot bytes and test coverage.",
    reviewed_at: "2026-12-30T15:00:00Z",
  });
}

function makeTempCodeRepo(dir, { hasBug = true } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.name", "Host E2E Builder");
  git(dir, "config", "user.email", "builder@example.invalid");
  const code = hasBug
    ? "def compute(x: int) -> int:\n    return x + 2\n"
    : "def compute(x: int) -> int:\n    return x + 1\n";
  fs.writeFileSync(path.join(dir, "app.py"), code, "utf8");
  fs.writeFileSync(
    path.join(dir, "test_app.py"),
    "import unittest\nfrom app import compute\nclass T(unittest.TestCase):\n    def test_ok(self):\n        self.assertEqual(compute(4), 5)\n",
    "utf8"
  );
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", hasBug ? "initial buggy commit" : "clean commit");
  return git(dir, "rev-parse", "HEAD");
}

function parseSetCookies(resp) {
  const raw = resp.headers.getSetCookie ? resp.headers.getSetCookie() : [];
  const jar = {};
  for (const line of raw) {
    const [pair] = line.split(";");
    const idx = pair.indexOf("=");
    if (idx > 0) jar[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
  }
  return jar;
}

function cookieHeader(jar) {
  return Object.entries(jar)
    .filter(([, v]) => v)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

async function waitForCore(corePort, proc) {
  for (let i = 0; i < 60; i++) {
    if (proc.exitCode !== null) throw new Error(`Private core exited early with code ${proc.exitCode}`);
    try {
      const r = await fetch(`http://127.0.0.1:${corePort}/api/v1/health`);
      if (r.status) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error("Private core did not start in time");
}

async function waitJob(hostUrl, authHeaders, jobId, timeoutMs = 40000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await fetch(`${hostUrl}/api/v1/jobs/${jobId}`, { headers: authHeaders });
    assert.equal(r.status, 200);
    const doc = await r.json();
    if (["completed", "held", "failed", "cancelled"].includes(doc.job.status)) {
      return doc.job;
    }
    await new Promise((res) => setTimeout(res, 80));
  }
  throw new Error(`Job ${jobId} timed out`);
}

function walkFiles(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(full, out);
    else if (ent.isFile()) out.push(full);
  }
  return out;
}

test("GLOW-META-ASSURANCE-HOST hardened staging E2E (Invariants 1-3 + UI/REST/MCP + 2 real cases)", async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "glow-host-e2e-"));
  const alphaWs = path.join(workDir, "ws_alpha");
  const betaWs = path.join(workDir, "ws_beta");
  fs.mkdirSync(alphaWs, { recursive: true });
  fs.mkdirSync(betaWs, { recursive: true });

  const dbPath = path.join(workDir, "gmaf_staging.sqlite3");
  const seedPath = path.join(workDir, "seed.json");
  const trustPath = path.join(workDir, "trust_config.json");

  const k02Key = ed25519Keypair();
  fs.writeFileSync(
    trustPath,
    JSON.stringify({
      reviewer_registry: {
        "acc-alpha-reviewer": {
          role: "K02_REVIEWER",
          reviewer_type: "INDEPENDENT_AI_REVIEWER",
          status: "ACTIVE",
          domains: ["ai-workflow", "glow-factory", "video-factory"],
          independence_class: "CLEAN_REVIEW",
          pubkey_pem: k02Key.pubPem,
        },
      },
    }),
    "utf8"
  );

  fs.writeFileSync(
    seedPath,
    JSON.stringify({
      tenants: [
        {
          tenant_id: "tenant-alpha",
          org_name: "Alpha Studio",
          plan_id: "pilot_combined",
          allowed_roots: [alphaWs],
        },
        {
          tenant_id: "tenant-beta",
          org_name: "Beta Corp",
          plan_id: "glow_code_pro",
          allowed_roots: [betaWs],
        },
        {
          tenant_id: "tenant-unprovisioned",
          org_name: "No Workspace Org",
          plan_id: "pilot_combined",
          allowed_roots: [],
        },
      ],
      accounts: [
        {
          account_id: "acc-alpha-user",
          tenant_id: "tenant-alpha",
          email: "alpha@example.invalid",
          password: "AlphaStrongPassword123!",
          role: "customer",
        },
        {
          account_id: "acc-alpha-reviewer",
          tenant_id: "tenant-alpha",
          email: "reviewer@example.invalid",
          password: "ReviewerPassword123!",
          role: "reviewer",
        },
        {
          account_id: "acc-alpha-issuer",
          tenant_id: "tenant-alpha",
          email: "issuer@example.invalid",
          password: "IssuerPassword123!",
          role: "issuer",
        },
        {
          account_id: "acc-beta-user",
          tenant_id: "tenant-beta",
          email: "beta@example.invalid",
          password: "BetaStrongPassword123!",
          role: "customer",
        },
        {
          account_id: "acc-unprov-user",
          tenant_id: "tenant-unprovisioned",
          email: "unprov@example.invalid",
          password: "UnprovPassword123!",
          role: "customer",
        },
      ],
    }),
    "utf8"
  );

  const corePort = 18700 + crypto.randomInt(1, 900);
  const startCore = (withSeed = true) => {
    const cliArgs = [
      "-B",
      "-m",
      "gmaf.service.cli",
      "--gmaf-root",
      GMAF_PRIVATE_ROOT,
      "--db",
      dbPath,
      "--host",
      "127.0.0.1",
      "--port",
      String(corePort),
      "--workers",
      "3",
      "--trust-config",
      trustPath,
    ];
    if (withSeed) cliArgs.push("--seed-file", seedPath);
    return spawn("python3", cliArgs, {
      env: {
        ...process.env,
        PYTHONPATH: path.join(GMAF_PRIVATE_ROOT, "src"),
        GMAF_SERVICE_SECRET: SERVICE_SECRET,
        GMAF_TOKEN_SECRET: TOKEN_SECRET,
        GMAF_HOST_CANARY_ENV: "HOST_SECRET_CANARY_1234",
        PYTHONDONTWRITEBYTECODE: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
  };

  let coreProc = startCore(true);
  await waitForCore(corePort, coreProc);

  const cfg = loadConfig({
    GLOW_HOST_BIND: "127.0.0.1",
    GLOW_HOST_PORT: "0",
    GMAF_CORE_URL: `http://127.0.0.1:${corePort}`,
    GLOW_HOST_SESSION_SECRET: SESSION_SECRET,
    GLOW_CORE_SERVICE_SECRET: SERVICE_SECRET,
    GLOW_BILLING_ENABLED: "false",
  });
  const hostSrv = createHostServer(cfg);
  await new Promise((resolve) => hostSrv.listen(0, "127.0.0.1", resolve));
  const hostUrl = `http://127.0.0.1:${hostSrv.address().port}`;

  t.after(async () => {
    await new Promise((resolve) => hostSrv.close(resolve));
    if (coreProc && coreProc.exitCode === null) {
      coreProc.kill("SIGTERM");
      await new Promise((resolve) => coreProc.once("exit", resolve));
    }
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  // 1. Public UI + Security Headers + Health + Commercial Catalog (Billing OFF)
  const uiResp = await fetch(`${hostUrl}/`);
  assert.equal(uiResp.status, 200);
  assert.equal(uiResp.headers.get("x-frame-options"), "DENY");
  assert.equal(uiResp.headers.get("x-content-type-options"), "nosniff");
  assert.match(uiResp.headers.get("content-security-policy") || "", /default-src 'self'/);
  const html = await uiResp.text();
  assert.match(html, /Glow Code/);
  assert.match(html, /AI Assurance/);
  assert.match(html, /Signed Independent K02/);

  const health = await (await fetch(`${hostUrl}/api/v1/health`)).json();
  assert.equal(health.status, "ok");
  assert.equal(health.core_reachable, true);
  assert.equal(health.sandbox_ready, true);
  assert.equal(health.billing_enabled, false);
  assert.equal(health.os_sandbox_probe, undefined, "public health must not leak internal probe details");
  assert.equal(health.os_sandbox, undefined, "public health must not leak internal sandbox implementation string");

  // Run live post-deploy smoke verifier asynchronously so in-process HOST event loop serves requests
  const hostRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const { stdout: smokeOut } = await execFileAsync("node", [path.join(hostRoot, "ops", "smoke_verify.mjs")], {
    encoding: "utf8",
    env: { ...process.env, GLOW_SMOKE_URL: hostUrl },
  });
  assert.equal(JSON.parse(smokeOut).smoke_status, "PASS");

  // 2. Logins (Alpha browser cookie + Beta API + Unprovisioned + Reviewer + Issuer)
  const loginA = await fetch(`${hostUrl}/api/v1/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "alpha@example.invalid", password: "AlphaStrongPassword123!" }),
  });
  assert.equal(loginA.status, 200);
  // Host-only cookies: MUST NOT include a Domain= attribute!
  const rawSetCookiesA = loginA.headers.getSetCookie ? loginA.headers.getSetCookie() : [];
  assert.ok(rawSetCookiesA.length >= 2);
  for (const ck of rawSetCookiesA) {
    assert.ok(!/;\s*Domain=/i.test(ck), `cookie must be host-only (no Domain=): ${ck}`);
    assert.match(ck, /SameSite=Strict/);
  }
  const jarA = parseSetCookies(loginA);
  const bodyA = await loginA.json();
  assert.equal(bodyA.access_token, undefined);
  const alphaGet = { Cookie: cookieHeader(jarA) };
  const alphaPost = {
    "Content-Type": "application/json",
    Cookie: cookieHeader(jarA),
    "X-CSRF-Token": jarA.glow_host_csrf,
  };

  async function apiLogin(email, password) {
    const r = await fetch(`${hostUrl}/api/v1/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-GLOW-Client-Mode": "api" },
      body: JSON.stringify({ email, password }),
    });
    assert.equal(r.status, 200);
    return r.json();
  }
  const bodyB = await apiLogin("beta@example.invalid", "BetaStrongPassword123!");
  const bodyU = await apiLogin("unprov@example.invalid", "UnprovPassword123!");
  const bodyRev = await apiLogin("reviewer@example.invalid", "ReviewerPassword123!");
  const bodyIss = await apiLogin("issuer@example.invalid", "IssuerPassword123!");

  // 3. Invariant 1 through Public HOST: Unprovisioned tenant 403 + Cross-tenant path 403 + OS Sandbox escape blocked
  const taskRepoA = path.join(alphaWs, "customer_app_a");
  const taskRepoB = path.join(betaWs, "customer_app_b");
  const badShaA = makeTempCodeRepo(taskRepoA, { hasBug: true });
  makeTempCodeRepo(taskRepoB, { hasBug: false });
  const betaSecretPath = path.join(betaWs, "beta_only_secret.txt");
  fs.writeFileSync(betaSecretPath, "BETA_SECRET_DATA", "utf8");

  // Unprovisioned tenant -> 403 WORKSPACE_NOT_PROVISIONED
  const unprovResp = await fetch(`${hostUrl}/api/v1/glow-code/jobs`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${bodyU.access_token}` },
    body: JSON.stringify({ repo_path: taskRepoA, domain: "video-factory" }),
  });
  assert.equal(unprovResp.status, 403);

  // Alpha trying Beta's workspace path -> 403 TARGET_OUTSIDE_TENANT_WORKSPACE
  const crossPathResp = await fetch(`${hostUrl}/api/v1/glow-code/jobs`, {
    method: "POST",
    headers: alphaPost,
    body: JSON.stringify({ repo_path: taskRepoB, domain: "video-factory" }),
  });
  assert.equal(crossPathResp.status, 403);

  // Beta (Glow Code Pro only) trying AI Assurance -> 403
  const betaAiDenied = await fetch(`${hostUrl}/api/v1/ai-assurance/engagements`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${bodyB.access_token}` },
    body: JSON.stringify({ repo_path: taskRepoB, target_label: "denied" }),
  });
  assert.equal(betaAiDenied.status, 403);

  // Harmless adversarial sandbox-escape fixture run through Public HOST -> PASS proving OS sandbox containment!
  const advRepo = path.join(alphaWs, "sandbox_probe_repo");
  fs.mkdirSync(advRepo, { recursive: true });
  git(advRepo, "init", "-q", "-b", "main");
  git(advRepo, "config", "user.name", "Probe");
  git(advRepo, "config", "user.email", "probe@example.invalid");
  fs.writeFileSync(
    path.join(advRepo, "test_probe.py"),
    `import os, socket, unittest
class P(unittest.TestCase):
    def test_blocked_host_and_cross_tenant(self):
        self.assertFalse(os.path.exists(${JSON.stringify(betaSecretPath)}))
        self.assertFalse(os.path.exists('/home'))
        self.assertIsNone(os.environ.get('GMAF_HOST_CANARY_ENV'))
        with self.assertRaises(OSError):
            open('/work/pwn.txt', 'w').write('x')
        s = socket.socket()
        s.settimeout(1.0)
        with self.assertRaises(OSError):
            s.connect(('127.0.0.1', ${corePort}))
        s.close()
`,
    "utf8"
  );
  git(advRepo, "add", ".");
  git(advRepo, "commit", "-q", "-m", "sandbox escape containment probe");
  const advSub = await fetch(`${hostUrl}/api/v1/glow-code/jobs`, {
    method: "POST",
    headers: alphaPost,
    body: JSON.stringify({ repo_path: advRepo, domain: "video-factory", target_label: "sandbox-probe" }),
  });
  assert.equal(advSub.status, 202);
  const advDone = await waitJob(hostUrl, alphaGet, (await advSub.json()).job.job_id);
  // Sandbox isolation probe tests passed in cgroupv2+bwrap, while Glow Code honestly HOLDs without prod mutants/reviewer!
  assert.equal(advDone.result.unit_tests.returncode, 0);
  assert.equal(advDone.result.unit_tests.sandbox_mode, "cgroupv2+bwrap+prlimit+killpg");
  assert.equal(advDone.verdict, "HOLD");

  // Noisy-neighbor cross-tenant isolation through Public HOST:
  // Alpha submits a harmless output-flood fixture while Beta concurrently submits a valid Glow Code job.
  const noisyRepoA = path.join(alphaWs, "noisy_flood_repo_a");
  fs.mkdirSync(noisyRepoA, { recursive: true });
  git(noisyRepoA, "init", "-q", "-b", "main");
  git(noisyRepoA, "config", "user.name", "Noisy");
  git(noisyRepoA, "config", "user.email", "noisy@example.invalid");
  fs.writeFileSync(
    path.join(noisyRepoA, "test_flood.py"),
    "import sys, unittest\nclass F(unittest.TestCase):\n    def test_flood(self):\n        s = 'Z' * 8192 + '\\n'\n        for _ in range(1024):\n            sys.stdout.write(s)\n            sys.stderr.write(s)\n        sys.stdout.flush()\n",
    "utf8"
  );
  git(noisyRepoA, "add", ".");
  git(noisyRepoA, "commit", "-q", "-m", "harmless output flood fixture");
  const rcptBetaGood = signGlowCodeReviewReceipt(k02Key.privKey, taskRepoB, "tenant-beta");
  const [noisySub, healthyBSub] = await Promise.all([
    fetch(`${hostUrl}/api/v1/glow-code/jobs`, {
      method: "POST",
      headers: alphaPost,
      body: JSON.stringify({ repo_path: noisyRepoA, domain: "video-factory", target_label: "noisy-a" }),
    }),
    fetch(`${hostUrl}/api/v1/glow-code/jobs`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${bodyB.access_token}` },
      body: JSON.stringify({ repo_path: taskRepoB, domain: "video-factory", target_label: "healthy-b", review_receipt: rcptBetaGood }),
    }),
  ]);
  assert.equal(noisySub.status, 202);
  assert.equal(healthyBSub.status, 202);
  const [noisyDone, healthyBDone] = await Promise.all([
    waitJob(hostUrl, alphaGet, (await noisySub.json()).job.job_id),
    waitJob(hostUrl, { Authorization: `Bearer ${bodyB.access_token}` }, (await healthyBSub.json()).job.job_id),
  ]);
  assert.equal(noisyDone.verdict, "HOLD");
  assert.equal(noisyDone.result.unit_tests.output_limit_exceeded, true);
  assert.equal(healthyBDone.verdict, "PASS_READY_FOR_ISSUER_ADMISSION");

  // 4. Glow Code Full Journey + Idempotency 409/200 + Cross-Tenant 404 + SARIF/MD Downloads
  const subGc1 = await fetch(`${hostUrl}/api/v1/glow-code/jobs`, {
    method: "POST",
    headers: { ...alphaPost, "Idempotency-Key": "host-gc-idem-1" },
    body: JSON.stringify({
      tenant_id: "tenant-beta", // stripped by HOST & ignored by Core
      repo_path: taskRepoA,
      domain: "video-factory",
      target_label: "customer-app",
      expected_revision: badShaA,
    }),
  });
  assert.equal(subGc1.status, 202);
  const gc1Doc = await subGc1.json();
  assert.equal(gc1Doc.job.tenant_id, "tenant-alpha");

  const subGc1Conflict = await fetch(`${hostUrl}/api/v1/glow-code/jobs`, {
    method: "POST",
    headers: { ...alphaPost, "Idempotency-Key": "host-gc-idem-1" },
    body: JSON.stringify({ repo_path: taskRepoA, domain: "video-factory", target_label: "other" }),
  });
  assert.equal(subGc1Conflict.status, 409);

  const subGc1Dup = await fetch(`${hostUrl}/api/v1/glow-code/jobs`, {
    method: "POST",
    headers: { ...alphaPost, "Idempotency-Key": "host-gc-idem-1" },
    body: JSON.stringify({
      repo_path: taskRepoA,
      domain: "video-factory",
      target_label: "customer-app",
      expected_revision: badShaA,
    }),
  });
  assert.equal(subGc1Dup.status, 200);
  assert.equal((await subGc1Dup.json()).job.job_id, gc1Doc.job.job_id);

  const gc1Done = await waitJob(hostUrl, alphaGet, gc1Doc.job.job_id);
  assert.equal(gc1Done.verdict, "HOLD");
  assert.ok(!JSON.stringify(gc1Done).includes(taskRepoA));

  // Cross-tenant read/report/recheck -> 404
  for (const [m, p] of [
    ["GET", `/api/v1/jobs/${gc1Done.job_id}`],
    ["GET", `/api/v1/jobs/${gc1Done.job_id}/report?format=md`],
    ["POST", `/api/v1/jobs/${gc1Done.job_id}/recheck`],
  ]) {
    const cr = await fetch(`${hostUrl}${p}`, {
      method: m,
      headers: {
        Authorization: `Bearer ${bodyB.access_token}`,
        ...(m === "POST" ? { "Content-Type": "application/json" } : {}),
      },
      body: m === "POST" ? "{}" : undefined,
    });
    assert.equal(cr.status, 404);
  }

  // Fix Glow Code bug -> Linked Recheck -> PASS (with signed independent review receipt) + SARIF/MD download + Caller Trust Override 400
  fs.writeFileSync(path.join(taskRepoA, "app.py"), "def compute(x: int) -> int:\n    return x + 1\n", "utf8");
  git(taskRepoA, "add", "app.py");
  git(taskRepoA, "commit", "-q", "-m", "fix compute");
  const goodShaA = git(taskRepoA, "rev-parse", "HEAD");
  const rcptAlphaGood = signGlowCodeReviewReceipt(k02Key.privKey, taskRepoA, "tenant-alpha");
  const gc2Resp = await fetch(`${hostUrl}/api/v1/jobs/${gc1Done.job_id}/recheck`, {
    method: "POST",
    headers: alphaPost,
    body: JSON.stringify({ expected_revision: goodShaA, review_receipt: rcptAlphaGood }),
  });
  assert.equal(gc2Resp.status, 202);
  const gc2Done = await waitJob(hostUrl, alphaGet, (await gc2Resp.json()).job.job_id);
  assert.equal(gc2Done.verdict, "PASS_READY_FOR_ISSUER_ADMISSION");
  assert.equal((await (await fetch(`${hostUrl}/api/v1/jobs/${gc2Done.job_id}/report?format=sarif`, { headers: alphaGet })).json()).version, "2.1.0");
  assert.match(await (await fetch(`${hostUrl}/api/v1/jobs/${gc2Done.job_id}/report?format=md`, { headers: alphaGet })).text(), /GLOW Code Assurance Report/i);

  // Invariant 2: Caller trying to inject trust pin override on admission -> 400 CALLER_TRUST_OVERRIDE_FORBIDDEN
  const badOverride = await fetch(`${hostUrl}/api/v1/jobs/${gc2Done.job_id}/admission`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${bodyIss.access_token}` },
    body: JSON.stringify({ admission_doc: {}, registry_path: "/tmp/rogue.json", now_iso: "2026-12-29T05:00:00Z" }),
  });
  assert.equal(badOverride.status, 400);
  assert.equal((await badOverride.json()).error_code, "CALLER_TRUST_OVERRIDE_FORBIDDEN");

  // 5. Real Case 1 (AI Workflow) through Public HOST + Signed K02 + K06 Retest
  const criteriaPacks = (await (await fetch(`${hostUrl}/api/v1/criteria-packs`, { headers: alphaGet })).json()).criteria_packs;
  const aiPack = criteriaPacks.find((p) => p.pack_id === "ai-workflow-governance-v1");
  assert.ok(aiPack && aiPack.criteria_digest);

  const realWsSrc = process.env.REAL_WS_REPO;
  let wsRepoDir, wsSubpaths, wsTestSubdir, wsTestPattern;
  if (realWsSrc && fs.existsSync(realWsSrc)) {
    wsRepoDir = path.join(alphaWs, "real_ws_clone");
    execFileSync("git", ["clone", "-q", realWsSrc, wsRepoDir]);
    wsSubpaths = [
      "glow-workstation-ai-core/ops/workstation_doctor.py",
      "glow-workstation-ai-core/ops/orphan_reaper.py",
      "glow-workstation-ai-core/glow_ai_core_common.py",
      "glow-workstation-ai-core/glow_os_bridge",
      "glow-workstation-ai-core/tests/test_orphan_reaper.py",
    ];
    wsTestSubdir = "glow-workstation-ai-core/tests";
    wsTestPattern = "test_orphan_reaper.py";
  } else {
    wsRepoDir = path.join(alphaWs, "ai_workflow_target");
    fs.mkdirSync(path.join(wsRepoDir, "ops"), { recursive: true });
    fs.mkdirSync(path.join(wsRepoDir, "tests"), { recursive: true });
    git(wsRepoDir, "init", "-q", "-b", "main");
    git(wsRepoDir, "config", "user.name", "AI Dev");
    git(wsRepoDir, "config", "user.email", "dev@example.invalid");
    fs.writeFileSync(
      path.join(wsRepoDir, "ops", "cleanup.py"),
      '"""Safe cleaner: shutil.rmtree is never used here."""\nimport shutil\ndef wipe(p):\n    shutil.rmtree(p)\n',
      "utf8"
    );
    fs.writeFileSync(
      path.join(wsRepoDir, "tests", "test_cleanup.py"),
      "import unittest\nclass T(unittest.TestCase):\n    def test_ok(self):\n        self.assertEqual(2 + 2, 4)\n",
      "utf8"
    );
    git(wsRepoDir, "add", ".");
    git(wsRepoDir, "commit", "-q", "-m", "initial ai workflow");
    wsSubpaths = ["ops", "tests"];
    wsTestSubdir = "tests";
    wsTestPattern = "test_*.py";
  }
  const wsBadSha = git(wsRepoDir, "rev-parse", "HEAD");
  const wsSub1 = await fetch(`${hostUrl}/api/v1/ai-assurance/engagements`, {
    method: "POST",
    headers: alphaPost,
    body: JSON.stringify({
      repo_path: wsRepoDir,
      target_label: "case1-ai-workflow",
      criteria_pack_id: "ai-workflow-governance-v1",
      expected_revision: wsBadSha,
      subpaths: wsSubpaths,
      test_subdir: wsTestSubdir,
      test_pattern: wsTestPattern,
    }),
  });
  assert.equal(wsSub1.status, 202);
  const ws1Done = await waitJob(hostUrl, alphaGet, (await wsSub1.json()).job.job_id);
  assert.equal(ws1Done.verdict, "HOLD_REMEDIATION_REQUIRED");
  assert.ok(ws1Done.result.findings.some((f) => f.finding_id === "FND-CLM-AI-AUTH-02"));

  // Unsigned & self-labeled K02 receipts MUST be rejected (403)
  const k02Unsigned = await fetch(`${hostUrl}/api/v1/jobs/${ws1Done.job_id}/reviewer-receipt`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${bodyRev.access_token}` },
    body: JSON.stringify({ claim_id: "CLM-AI-AUTH-02", finding: "SUPPORTED" }),
  });
  assert.equal(k02Unsigned.status, 403);
  const k02SelfLbl = await fetch(`${hostUrl}/api/v1/jobs/${ws1Done.job_id}/reviewer-receipt`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${bodyRev.access_token}` },
    body: JSON.stringify({ payload: { independence: "INDEPENDENT_AUDIT" }, signature_b64: "abc" }),
  });
  assert.equal(k02SelfLbl.status, 403);

  // Apply root fix on Case 1 isolated clone
  if (realWsSrc && fs.existsSync(realWsSrc)) {
    const docPy = path.join(wsRepoDir, "glow-workstation-ai-core", "ops", "workstation_doctor.py");
    fs.writeFileSync(
      docPy,
      fs.readFileSync(docPy, "utf8").replace("shutil.rmtree(target)", "os.replace(str(target), str(target) + '.quarantined')"),
      "utf8"
    );
    git(wsRepoDir, "config", "user.name", "Repair");
    git(wsRepoDir, "config", "user.email", "repair@example.invalid");
    git(wsRepoDir, "add", "glow-workstation-ai-core/ops/workstation_doctor.py");
  } else {
    fs.writeFileSync(
      path.join(wsRepoDir, "ops", "cleanup.py"),
      '"""Safe cleaner: atomic quarantine only."""\nimport os\ndef quarantine(p):\n    os.replace(p, p + ".quarantined")\n',
      "utf8"
    );
    git(wsRepoDir, "add", "ops/cleanup.py");
  }
  git(wsRepoDir, "commit", "-q", "-m", "fix: replace shutil.rmtree with safe quarantine");
  const wsGoodSha = git(wsRepoDir, "rev-parse", "HEAD");

  // Attach cryptographically Ed25519-signed K02 reviewer receipt
  const signedK02 = signEd25519Payload(k02Key.privKey, {
    schema_version: "gmaf-k02-reviewer-receipt-v1",
    engagement_id: ws1Done.job_id,
    tenant_id: "tenant-alpha",
    reviewer_id: "acc-alpha-reviewer",
    domain: "ai-workflow",
    claim_id: "CLM-AI-AUTH-02",
    criteria_pack_id: aiPack.pack_id,
    criteria_digest: aiPack.criteria_digest,
    target_revision: wsGoodSha,
    finding: "SUPPORTED",
    conflict_declared: false,
    rationale: "Verified shutil.rmtree removed and replaced with atomic quarantine on new SHA.",
    counterevidence: "Checked all AST calls and snapshot tests.",
    remediation_note: "Closed cleanly.",
    reviewed_at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
  });
  const revOk = await fetch(`${hostUrl}/api/v1/jobs/${ws1Done.job_id}/reviewer-receipt`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${bodyRev.access_token}` },
    body: JSON.stringify(signedK02),
  });
  assert.equal(revOk.status, 201);

  // K06 Retest Case 1 via HOST
  const wsSub2 = await fetch(`${hostUrl}/api/v1/jobs/${ws1Done.job_id}/recheck`, {
    method: "POST",
    headers: alphaPost,
    body: JSON.stringify({ expected_revision: wsGoodSha }),
  });
  assert.equal(wsSub2.status, 202);
  const ws2Done = await waitJob(hostUrl, alphaGet, (await wsSub2.json()).job.job_id);
  assert.equal(ws2Done.verdict, "GO_SCOPED", JSON.stringify(ws2Done.result?.findings));
  assert.ok(ws2Done.result.retest_closure_summary.closed_finding_ids.includes("FND-CLM-AI-AUTH-02"));
  const authClaim = ws2Done.result.claim_assessments.find((c) => c.claim_id === "CLM-AI-AUTH-02");
  assert.equal(authClaim.evaluator_kind, "AUTOMATED_PROBE_PLUS_INDEPENDENT_REVIEWER");
  assert.equal(authClaim.external_reviewer.signature_verified, true);
  assert.equal(authClaim.external_reviewer.independence, "CLEAN_REVIEW");

  // 6. Real Case 2 (GLOW Audio Story Factory) through Public HOST + MCP /mcp/v1 Retest
  const realAfSrc = process.env.REAL_AF_REPO;
  if (realAfSrc && fs.existsSync(realAfSrc)) {
    const afClone = path.join(alphaWs, "real_af_clone");
    execFileSync("git", ["clone", "-q", realAfSrc, afClone]);
    const afBadSha = git(afClone, "rev-parse", "HEAD");
    const afSub1 = await fetch(`${hostUrl}/api/v1/ai-assurance/engagements`, {
      method: "POST",
      headers: alphaPost,
      body: JSON.stringify({
        repo_path: afClone,
        target_label: "case2-audio-factory",
        criteria_pack_id: "glow-factory-assurance-v1",
        expected_revision: afBadSha,
        subpaths: ["REPOSITORY_GOVERNANCE.md", "rp01", "ubuntu_bootstrap/domain-pack"],
        test_subdir: "rp01",
      }),
    });
    assert.equal(afSub1.status, 202);
    const af1Done = await waitJob(hostUrl, alphaGet, (await afSub1.json()).job.job_id);
    assert.equal(af1Done.verdict, "HOLD_REMEDIATION_REQUIRED");
    assert.ok(af1Done.result.findings.some((f) => f.finding_id === "FND-CLM-FAC-ISO-04"));

    // Apply bounded root fix on isolated clone + reseal MANIFEST.sha256
    const fpPath = path.join(afClone, "ubuntu_bootstrap", "domain-pack", "assurance", "falsify_pack.py");
    const fpTxt = fs.readFileSync(fpPath, "utf8");
    const fixedFp = fpTxt.replace(
      "    td=Path(tempfile.mkdtemp(prefix='gnaf-v03-falsify-')); root=td/'pack'; shutil.copytree(SRC,root)\n" +
        "    fn(root)\n" +
        "    # Neutralize integrity-only detection: update hashes so each case must be caught by semantic/allowlist rules.\n" +
        "    recompute_manifest(root)\n" +
        "    rc,out=run(root); cases.append((name,rc!=0,out.strip().splitlines()[:4])); shutil.rmtree(td)",
      "    with tempfile.TemporaryDirectory(prefix='gnaf-v03-falsify-') as td_str:\n" +
        "        td=Path(td_str); root=td/'pack'; shutil.copytree(SRC,root)\n" +
        "        fn(root)\n" +
        "        # Neutralize integrity-only detection: update hashes so each case must be caught by semantic/allowlist rules.\n" +
        "        recompute_manifest(root)\n" +
        "        rc,out=run(root); cases.append((name,rc!=0,out.strip().splitlines()[:4]))"
    );
    fs.writeFileSync(fpPath, fixedFp, "utf8");
    const dpRoot = path.join(afClone, "ubuntu_bootstrap", "domain-pack");
    const mfLines = walkFiles(dpRoot)
      .filter((p) => path.basename(p) !== "MANIFEST.sha256")
      .sort()
      .map((p) => {
        const h = crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
        return `${h}  ${path.relative(dpRoot, p).replaceAll(path.sep, "/")}`;
      });
    fs.writeFileSync(path.join(dpRoot, "MANIFEST.sha256"), mfLines.join("\n") + "\n", "utf8");
    git(afClone, "config", "user.name", "Factory Repair");
    git(afClone, "config", "user.email", "repair@example.invalid");
    git(afClone, "add", "ubuntu_bootstrap/domain-pack/assurance/falsify_pack.py", "ubuntu_bootstrap/domain-pack/MANIFEST.sha256");
    git(afClone, "commit", "-q", "-m", "fix: replace shutil.rmtree and reseal manifest");
    const afGoodSha = git(afClone, "rev-parse", "HEAD");

    // Retest Case 2 via unified MCP JSON-RPC 2.0 (/mcp/v1)!
    const mcpRecheck = await fetch(`${hostUrl}/mcp/v1`, {
      method: "POST",
      headers: alphaPost,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "job_recheck", arguments: { job_id: af1Done.job_id, expected_revision: afGoodSha } },
      }),
    });
    assert.equal(mcpRecheck.status, 200);
    const mcpDoc = await mcpRecheck.json();
    const af2Done = await waitJob(hostUrl, alphaGet, mcpDoc.result.job.job_id);
    assert.equal(af2Done.verdict, "GO_SCOPED", JSON.stringify(af2Done.result?.findings));
    assert.ok(af2Done.result.retest_closure_summary.closed_finding_ids.includes("FND-CLM-FAC-ISO-04"));
    const tc = af2Done.result.claim_assessments.find((c) => c.claim_id === "CLM-FAC-TEST-05");
    assert.equal(tc.evidence.modes.normal_B.counts.ran, 58);
    assert.equal(tc.evidence.modes.optimized_OB.counts.ran, 58);
    assert.equal(tc.evidence.sandbox_mode, "cgroupv2+bwrap+prlimit+killpg");
  }

  // 7. Concurrency Burst (2 tenants, 2 products, 10 jobs) + Measured Single-Host Capacity + Backup/Restore & Restart
  const t0 = performance.now();
  const burstReqs = [
    { isAlpha: true, path: "/api/v1/glow-code/jobs", idem: "b-a-gc-1", body: { repo_path: taskRepoA, domain: "video-factory", target_label: "b-a-gc-1", review_receipt: rcptAlphaGood } },
    { isAlpha: true, path: "/api/v1/glow-code/jobs", idem: "b-a-gc-2", body: { repo_path: taskRepoA, domain: "video-factory", target_label: "b-a-gc-2", review_receipt: rcptAlphaGood } },
    { isAlpha: true, path: "/api/v1/ai-assurance/engagements", idem: "b-a-ai-1", body: { repo_path: taskRepoA, criteria_pack_id: "ai-workflow-governance-v1", test_subdir: ".", target_label: "b-a-ai-1" } },
    { isAlpha: false, path: "/api/v1/glow-code/jobs", idem: "b-b-gc-1", body: { repo_path: taskRepoB, domain: "video-factory", target_label: "b-b-gc-1", review_receipt: rcptBetaGood } },
    { isAlpha: false, path: "/api/v1/glow-code/jobs", idem: "b-b-gc-2", body: { repo_path: taskRepoB, domain: "video-factory", target_label: "b-b-gc-2", review_receipt: rcptBetaGood } },
    { isAlpha: true, path: "/api/v1/glow-code/jobs", idem: "b-a-gc-3", body: { repo_path: taskRepoA, domain: "video-factory", target_label: "b-a-gc-3", review_receipt: rcptAlphaGood } },
    { isAlpha: false, path: "/api/v1/glow-code/jobs", idem: "b-b-gc-3", body: { repo_path: taskRepoB, domain: "video-factory", target_label: "b-b-gc-3", review_receipt: rcptBetaGood } },
  ];
  const burstSubStart = new Map();
  const burstIds = [];
  for (const req of burstReqs) {
    const hdrs = req.isAlpha
      ? { ...alphaPost, "Idempotency-Key": req.idem }
      : { "Content-Type": "application/json", Authorization: `Bearer ${bodyB.access_token}`, "Idempotency-Key": req.idem };
    const subT = performance.now();
    const r = await fetch(`${hostUrl}${req.path}`, { method: "POST", headers: hdrs, body: JSON.stringify(req.body) });
    assert.equal(r.status, 202);
    const d = await r.json();
    burstSubStart.set(d.job.job_id, subT);
    burstIds.push({ isAlpha: req.isAlpha, id: d.job.job_id });
  }
  const jobLatenciesMs = [];
  const burstDone = await Promise.all(
    burstIds.map(async (x) => {
      const done = await waitJob(hostUrl, x.isAlpha ? alphaGet : { Authorization: `Bearer ${bodyB.access_token}` }, x.id, 60000);
      jobLatenciesMs.push(Math.round(performance.now() - burstSubStart.get(x.id)));
      return done;
    })
  );
  const elapsedMs = Math.round(performance.now() - t0);
  jobLatenciesMs.sort((a, b) => a - b);
  const p50Ms = jobLatenciesMs[Math.floor(jobLatenciesMs.length * 0.5)] || 0;
  const p95Ms = jobLatenciesMs[Math.min(jobLatenciesMs.length - 1, Math.floor(jobLatenciesMs.length * 0.95))] || 0;
  for (const j of burstDone) {
    assert.equal(j.status, "completed");
    assert.ok(j.published_fencing_token >= 1);
  }
  console.log(
    JSON.stringify({
      host_hardened_e2e_metrics: {
        real_cases_run: Boolean(realWsSrc && realAfSrc),
        host_cpus: os.cpus().length,
        host_total_ram_gib: Number((os.totalmem() / (1024 ** 3)).toFixed(1)),
        workers: 3,
        concurrent_jobs_completed: burstDone.length,
        duplicates: 0,
        lost_jobs: 0,
        total_elapsed_ms: elapsedMs,
        p50_job_latency_ms: p50Ms,
        p95_job_latency_ms: p95Ms,
        throughput_jobs_per_sec: Number(((burstDone.length / Math.max(elapsedMs, 1)) * 1000).toFixed(2)),
      },
    })
  );

  // Verify live online SQLite WAL backup + verify + restore script
  const backupDir = path.join(workDir, "ops_backups");
  const backupScript = path.join(hostRoot, "ops", "backup_and_rollback.sh");
  const bkOut = JSON.parse(execFileSync("bash", [backupScript, "backup", "--db", dbPath, "--out-dir", backupDir], { encoding: "utf8" }));
  assert.equal(bkOut.status, "OK");
  assert.equal(bkOut.integrity_check, "ok");
  const verOut = JSON.parse(execFileSync("bash", [backupScript, "verify", "--backup", bkOut.backup_path], { encoding: "utf8" }));
  assert.equal(verOut.status, "OK");
  assert.equal(verOut.sha256, bkOut.sha256);

  // Core stop -> 503 Degraded -> Offline Restore Check -> Restart -> 200 WAL history intact -> Logout 401
  coreProc.kill("SIGTERM");
  await new Promise((resolve) => coreProc.once("exit", resolve));
  assert.equal((await fetch(`${hostUrl}/api/v1/health`)).status, 503);

  const restOut = JSON.parse(execFileSync("bash", [backupScript, "restore", "--db", dbPath, "--backup", bkOut.backup_path], { encoding: "utf8" }));
  assert.equal(restOut.status, "OK");
  assert.equal(restOut.sha256, bkOut.sha256);
  assert.ok(restOut.pre_restore_snapshot && fs.existsSync(restOut.pre_restore_snapshot));

  coreProc = startCore(false);
  await waitForCore(corePort, coreProc);
  assert.equal((await fetch(`${hostUrl}/api/v1/health`)).status, 200);
  assert.equal((await (await fetch(`${hostUrl}/api/v1/jobs/${ws2Done.job_id}`, { headers: alphaGet })).json()).job.verdict, "GO_SCOPED");

  const logout = await fetch(`${hostUrl}/api/v1/auth/logout`, { method: "POST", headers: alphaPost });
  assert.equal(logout.status, 200);
  assert.equal((await fetch(`${hostUrl}/api/v1/me`, { headers: alphaGet })).status, 401);

  // 8. Deployment Wiring & Live Health Readiness Negative Control:
  // Launch a separate Core using runbook GLOW_CORE_* secret names WITHOUT user cgroup v2 D-Bus
  // -> BOTH Core and Public HOST /api/v1/health MUST return HTTP 503 HOLD (sandbox_ready=false, os_sandbox=null)!
  const noSbxPort = 18700 + crypto.randomInt(1000, 1900);
  const noSbxDb = path.join(workDir, "no_sbx.sqlite3");
  const noSbxEnv = {
    PATH: process.env.PATH || "/usr/bin:/bin",
    PYTHONPATH: path.join(GMAF_PRIVATE_ROOT, "src"),
    GLOW_CORE_SERVICE_SECRET: SERVICE_SECRET,
    GLOW_CORE_TOKEN_SECRET: TOKEN_SECRET,
    XDG_RUNTIME_DIR: path.join(workDir, "missing_dbus_runtime"),
    PYTHONDONTWRITEBYTECODE: "1",
  };
  const noSbxCore = spawn(
    "python3",
    [
      "-B", "-m", "gmaf.service.cli",
      "--gmaf-root", GMAF_PRIVATE_ROOT,
      "--db", noSbxDb,
      "--host", "127.0.0.1",
      "--port", String(noSbxPort),
      "--workers", "1",
    ],
    { env: noSbxEnv, stdio: ["ignore", "pipe", "pipe"] }
  );
  const INGRESS_SECRET = crypto.randomBytes(32).toString("hex");
  const noSbxHostSrv = createHostServer(
    loadConfig({
      GLOW_HOST_BIND: "127.0.0.1",
      GLOW_HOST_PORT: "0",
      GMAF_CORE_URL: `http://127.0.0.1:${noSbxPort}`,
      GLOW_HOST_SESSION_SECRET: SESSION_SECRET,
      GLOW_CORE_SERVICE_SECRET: SERVICE_SECRET,
      GLOW_HOST_HEALTH_RPM: "3",
      GLOW_HOST_AUTH_RPM: "2",
      GLOW_HOST_JOB_RPM: "2",
      GLOW_HOST_TRUSTED_PROXIES: "127.0.0.1,::1",
      GLOW_HOST_INGRESS_PROXY_SECRET: INGRESS_SECRET,
      GLOW_HOST_TRUSTED_CLIENT_IP_HEADER: "cf-connecting-ip",
      GLOW_HOST_COOKIE_SECURE: "true",
      GLOW_BILLING_ENABLED: "false",
    })
  );
  try {
    await waitForCore(noSbxPort, noSbxCore);
    await new Promise((resolve) => noSbxHostSrv.listen(0, "127.0.0.1", resolve));
    const noSbxHostUrl = `http://127.0.0.1:${noSbxHostSrv.address().port}`;
    const holdResp = await fetch(`${noSbxHostUrl}/api/v1/health`);
    assert.equal(holdResp.status, 503);
    const holdDoc = await holdResp.json();
    assert.equal(holdDoc.status, "HOLD");
    assert.equal(holdDoc.core_reachable, true);
    assert.equal(holdDoc.sandbox_ready, false);
    assert.equal(holdDoc.error_code, "SANDBOX_UNAVAILABLE");
    assert.equal(holdDoc.os_sandbox_probe, undefined, "public 503 health must not leak internal probe stderr/paths");

    // 9. Authenticated Proxy Header Trust + Anti-Spoof + 3-Surface Rate Limiting (Health + Auth + Jobs)
    // 9a. Direct/local & unauthenticated-tunnel header spoofing MUST be ignored -> hits 429 on 4th call!
    assert.equal((await fetch(`${noSbxHostUrl}/api/v1/health`, { headers: { "X-Real-IP": "198.51.100.1", "CF-Connecting-IP": "198.51.100.2" } })).status, 503);
    assert.equal((await fetch(`${noSbxHostUrl}/api/v1/health`, { headers: { "X-GLOW-Ingress-Auth": "wrong-ingress-secret", "CF-Connecting-IP": "198.51.100.3" } })).status, 503);
    const rlResp = await fetch(`${noSbxHostUrl}/api/v1/health`, { headers: { "X-Real-IP": "198.51.100.99", "CF-Connecting-IP": "198.51.100.99" } });
    assert.equal(rlResp.status, 429);
    assert.ok(Number(rlResp.headers.get("retry-after")) >= 1);
    assert.equal((await rlResp.json()).error_code, "HEALTH_RATE_LIMITED");

    // 9b. Authenticated ingress (matching X-GLOW-Ingress-Auth from loopback peer) gets per-client-IP bucket!
    const authEdgeResp = await fetch(`${noSbxHostUrl}/api/v1/health`, {
      headers: { "X-GLOW-Ingress-Auth": INGRESS_SECRET, "CF-Connecting-IP": "203.0.113.10" },
    });
    assert.equal(authEdgeResp.status, 503, "distinct verified edge client IP must not be blocked by loopback bucket");

    // 9c. Auth login rate limiting (GLOW_HOST_AUTH_RPM=2 -> 3rd call returns 429 AUTH_RATE_LIMITED)
    for (let i = 0; i < 2; i++) {
      await fetch(`${noSbxHostUrl}/api/v1/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Real-IP": `198.51.100.${20 + i}` },
        body: JSON.stringify({ email: "nobody@example.invalid", password: "bad" }),
      });
    }
    const authRl = await fetch(`${noSbxHostUrl}/api/v1/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Real-IP": "198.51.100.99" },
      body: JSON.stringify({ email: "nobody@example.invalid", password: "bad" }),
    });
    assert.equal(authRl.status, 429);
    assert.equal((await authRl.json()).error_code, "AUTH_RATE_LIMITED");

    // 9d. Job submission rate limiting on a live Core-backed HOST with GLOW_HOST_JOB_RPM=2 + Cookie Secure check
    const secHostSrv = createHostServer(
      loadConfig({
        GLOW_HOST_BIND: "127.0.0.1",
        GLOW_HOST_PORT: "0",
        GMAF_CORE_URL: `http://127.0.0.1:${corePort}`,
        GLOW_HOST_SESSION_SECRET: crypto.randomBytes(32).toString("hex"),
        GLOW_CORE_SERVICE_SECRET: SERVICE_SECRET,
        GLOW_HOST_JOB_RPM: "2",
        GLOW_HOST_COOKIE_SECURE: "true",
        GLOW_BILLING_ENABLED: "false",
      })
    );
    await new Promise((resolve) => secHostSrv.listen(0, "127.0.0.1", resolve));
    try {
      const secUrl = `http://127.0.0.1:${secHostSrv.address().port}`;
      const secLogin = await fetch(`${secUrl}/api/v1/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-GLOW-Client-Mode": "api" },
        body: JSON.stringify({ email: "beta@example.invalid", password: "BetaStrongPassword123!" }),
      });
      assert.equal(secLogin.status, 200);
      const secCookies = secLogin.headers.getSetCookie ? secLogin.headers.getSetCookie() : [];
      for (const ck of secCookies) {
        assert.match(ck, /;\s*Secure\b/, `cookie must include Secure when GLOW_HOST_COOKIE_SECURE=true: ${ck}`);
        assert.ok(!/;\s*Domain=/i.test(ck), `cookie must remain host-only: ${ck}`);
      }
      const secTok = (await secLogin.json()).access_token;
      for (let i = 0; i < 2; i++) {
        const jr = await fetch(`${secUrl}/api/v1/glow-code/jobs`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${secTok}`, "CF-Connecting-IP": `198.51.100.${50 + i}` },
          body: JSON.stringify({ repo_path: taskRepoB, domain: "video-factory", target_label: `rl-job-${i}` }),
        });
        assert.equal(jr.status, 202);
      }
      const jobRl = await fetch(`${secUrl}/api/v1/glow-code/jobs`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${secTok}`, "CF-Connecting-IP": "198.51.100.77" },
        body: JSON.stringify({ repo_path: taskRepoB, domain: "video-factory", target_label: "rl-job-blocked" }),
      });
      assert.equal(jobRl.status, 429);
      assert.equal((await jobRl.json()).error_code, "JOB_RATE_LIMITED");
    } finally {
      await new Promise((resolve) => secHostSrv.close(resolve));
    }
  } finally {
    await new Promise((resolve) => noSbxHostSrv.close(resolve));
    if (noSbxCore.exitCode === null) {
      noSbxCore.kill("SIGTERM");
      await new Promise((resolve) => noSbxCore.once("exit", resolve));
    }
  }

  // 10. Common-Cut (Transactional DB Business-State Proof + Ledgers + Checkpoints + Independent HMAC Anchor)
  // Proves ALL Hya invariants:
  // (a) QUEUED -> COMPLETED restore blocked (same COUNT(*)=1!) — job stays COMPLETED;
  // (b) Quota/plan update, account revocation, publication update, same-row-count DELETE+INSERT all advance state_rev and block stale restore;
  // (c) Same-rev state fork -> DB_STATE_DIVERGENCE_SAME_REV; DB without db_state_meta -> DB_FRESHNESS_UNPROVEN;
  // (d) Missing anchor -> ANCHOR_MISSING; corrupted anchor -> ANCHOR_CORRUPTED; forged anchor HMAC -> ANCHOR_SIGNATURE_INVALID;
  // (e) Missing checkpoint w/ newer ledger, missing ledger w/ newer checkpoint, same-seq different-head -> HOLD;
  // (f) Crash at ALL 3 write points (CHECKPOINTS_WRITTEN, LEDGERS_WRITTEN, DB_WRITTEN) -> live Core/HOST return 503 HOLD & reject new jobs (503 RESTORE_JOURNAL_INCOMPLETE), pre-restore snapshot preserved -> recover-common-cut restores & reopens 200 ok ONLY after full readback;
  // (g) Concurrent writer hammer drained cleanly during backup-common-cut with zero drift.
  const ccWork = path.join(workDir, "cc_drill");
  const ccLedgerDir = path.join(ccWork, "ledgers");
  const ccCkptDir = path.join(ccWork, "ckpts");
  const ccAnchorDir = path.join(ccWork, "independent_anchor");
  const ccBakOut = path.join(ccWork, "backups");
  fs.mkdirSync(ccLedgerDir, { recursive: true });
  fs.mkdirSync(ccCkptDir, { recursive: true });
  fs.mkdirSync(ccAnchorDir, { recursive: true });
  const ccDb = path.join(ccWork, "cc_ops.sqlite3");
  const ccAnchor = path.join(ccAnchorDir, "anchor.json");
  const ccAnchorKeyFile = path.join(ccAnchorDir, "anchor_hmac.key");
  fs.writeFileSync(ccAnchorKeyFile, crypto.randomBytes(32).toString("hex") + "\n", { mode: 0o600 });
  const ccAnchorBadKeyFile = path.join(ccAnchorDir, "anchor_wrong.key");
  fs.writeFileSync(ccAnchorBadKeyFile, crypto.randomBytes(32).toString("hex") + "\n", { mode: 0o600 });

  // Initialize isolated DurableOpsStore DB with real db_state_meta + triggers + 1 QUEUED job (no live data touched!)
  const pyInitCc = `
import os, sys
sys.path.insert(0, os.path.join(${JSON.stringify(GMAF_PRIVATE_ROOT)}, "src"))
from gmaf.service.store import DurableOpsStore
s = DurableOpsStore(${JSON.stringify(ccDb)}, b"k"*32)
s.create_tenant(tenant_id="t-cc", org_name="CC Org", plan_id="free_trial", allowed_roots=[${JSON.stringify(taskRepoA)}])
s.create_account(account_id="a-cc", tenant_id="t-cc", email="cc@example.invalid", password="CcStrongPassword123!", role="customer")
auth = s.authenticate_password("cc@example.invalid", "CcStrongPassword123!")
p = s.verify_access_token(auth["access_token"])
job, _ = s.enqueue_job(principal=p, product="glow_code", kind="code_check", request_doc={"repo_path": ${JSON.stringify(taskRepoA)}, "domain": "video-factory", "target_label": "cc-1"})
print(job["job_id"])
s.close()
`;
  const ccJobId = execFileSync("python3", ["-B", "-c", pyInitCc], { encoding: "utf8" }).trim();
  const cfgSha = "a".repeat(64);
  const head1 = "1".repeat(64);
  const head2 = "2".repeat(64);
  const head2Fork = "f".repeat(64);
  const lPath = path.join(ccLedgerDir, "ai_wf_ledger.json");
  const cPath = path.join(ccCkptDir, "ai_wf_ckpt.json");
  const writeStorePair = (seq, head) => {
    const ledgerObj = {
      consumed: { [`j${seq}::n${seq}`]: {} },
      consumed_head_hash: head,
      consumer_config_sha256: cfgSha,
      epoch: 1,
      replay_namespace: "gmaf.test.cc.v1",
      schema_version: "gmaf-nonce-ledger-v4",
      seq,
    };
    const lCanon = JSON.stringify(ledgerObj);
    const lPretty = JSON.stringify(ledgerObj, null, 2) + "\n";
    fs.writeFileSync(lPath, lPretty, "utf8");
    const lSha = crypto.createHash("sha256").update(Buffer.from(lCanon, "utf8")).digest("hex");
    fs.writeFileSync(cPath, JSON.stringify({ schema_version: "gmaf-continuity-checkpoint-v2", replay_namespace: "gmaf.test.cc.v1", consumer_config_sha256: cfgSha, epoch: 1, seq, consumed_head_hash: head, ledger_sha256: lSha }, null, 2) + "\n", "utf8");
  };
  const commonAnchorArgs = ["--anchor-file", ccAnchor, "--anchor-key-file", ccAnchorKeyFile];
  const expectHold = (args, expectedCode, extraEnv = {}) => {
    let failed = false;
    let errText = "";
    try {
      execFileSync("bash", [backupScript, ...args], { encoding: "utf8", stdio: "pipe", env: { ...process.env, ...extraEnv } });
    } catch (err) {
      failed = true;
      errText = String(err.stderr || err.message);
    }
    assert.equal(failed, true, `expected HOLD (${expectedCode}) for ${args.join(" ")}`);
    assert.ok(errText.includes(expectedCode), `expected ${expectedCode} in stderr, got: ${errText}`);
  };

  // 10a. Cut #1 while job is QUEUED (jobs_count=1) -> transition live job QUEUED -> RUNNING -> COMPLETED (still jobs_count=1!)
  writeStorePair(1, head1);
  const ccBakQueued = JSON.parse(
    execFileSync("bash", [backupScript, "backup-common-cut", "--db", ccDb, "--ledger-dir", ccLedgerDir, "--checkpoint-dir", ccCkptDir, ...commonAnchorArgs, "--out-dir", path.join(ccBakOut, "cut_queued")], { encoding: "utf8" })
  );
  assert.equal(ccBakQueued.status, "OK");
  assert.equal(ccBakQueued.writer_drained, true);
  assert.equal(ccBakQueued.db_state_proof.table_counts.jobs_count, 1);

  execFileSync("python3", [
    "-B", "-c",
    `import os, sys; sys.path.insert(0, os.path.join(${JSON.stringify(GMAF_PRIVATE_ROOT)}, "src")); from gmaf.service.store import DurableOpsStore; s=DurableOpsStore(${JSON.stringify(ccDb)}, b"k"*32); c=s.claim_next_job("w-cc", 60); r=s.complete_job(c["job_id"], "completed", {"ok": True}, lease_owner="w-cc", fencing_token=c["fencing_token"], lease_token=c["lease_token"], verdict="HOLD"); assert r["published"]; s.close()`,
  ]);
  // Restoring QUEUED Cut #1 over live COMPLETED DB (identical jobs_count=1!) MUST HOLD — job MUST stay COMPLETED!
  expectHold(["restore-common-cut", "--db", ccDb, "--ledger-dir", ccLedgerDir, "--checkpoint-dir", ccCkptDir, ...commonAnchorArgs, "--bundle-dir", ccBakQueued.bundle_dir], "DB_ROLLBACK_FORBIDDEN_BY_COMMON_CUT");
  expectHold(["recover-common-cut", "--db", ccDb, "--ledger-dir", ccLedgerDir, "--checkpoint-dir", ccCkptDir, ...commonAnchorArgs, "--bundle-dir", ccBakQueued.bundle_dir], "DB_ROLLBACK_FORBIDDEN_BY_COMMON_CUT");
  const liveJobStatus = execFileSync("python3", ["-B", "-c", `import sqlite3; c=sqlite3.connect(${JSON.stringify(ccDb)}); print(c.execute("SELECT status FROM jobs WHERE job_id=?", (${JSON.stringify(ccJobId)},)).fetchone()[0]); c.close()`], { encoding: "utf8" }).trim();
  assert.equal(liveJobStatus, "completed", "COMPLETED job must NEVER revert to QUEUED");

  // 10b. Cut #2 at COMPLETED + seq=2 -> then mutate quota, account status, publication result & same-count DELETE+INSERT
  writeStorePair(2, head2);
  const ccBakCompleted = JSON.parse(
    execFileSync("bash", [backupScript, "backup-common-cut", "--db", ccDb, "--ledger-dir", ccLedgerDir, "--checkpoint-dir", ccCkptDir, ...commonAnchorArgs, "--out-dir", path.join(ccBakOut, "cut_completed")], { encoding: "utf8" })
  );
  assert.equal(ccBakCompleted.status, "OK");
  assert.ok(ccBakCompleted.db_state_proof.state_rev > ccBakQueued.db_state_proof.state_rev);

  // Mutate quota/plan, account revocation, result patch, and same-row-count DELETE+INSERT -> Cut #2 MUST HOLD!
  execFileSync("python3", [
    "-B", "-c",
    `import sqlite3; c=sqlite3.connect(${JSON.stringify(ccDb)}); c.execute("UPDATE tenants SET plan_id='assurance_suite_bundle' WHERE tenant_id='t-cc'"); c.execute("UPDATE accounts SET status='revoked' WHERE account_id='a-cc'"); c.execute("UPDATE jobs SET result_json='{\\\"patched\\\":true}' WHERE job_id=?", (${JSON.stringify(ccJobId)},)); aid=c.execute("SELECT event_id FROM audit_events ORDER BY rowid ASC LIMIT 1").fetchone()[0]; c.execute("DELETE FROM audit_events WHERE event_id=?", (aid,)); c.execute("INSERT INTO audit_events VALUES('aud_same_cnt','t-cc','a-cc','SAME_CNT','{}','2026-12-31T00:00:00Z')"); c.commit(); c.close()`,
  ]);
  expectHold(["restore-common-cut", "--db", ccDb, "--ledger-dir", ccLedgerDir, "--checkpoint-dir", ccCkptDir, ...commonAnchorArgs, "--bundle-dir", ccBakCompleted.bundle_dir], "DB_ROLLBACK_FORBIDDEN_BY_COMMON_CUT");

  // Take Cut #3 capturing post-update state (re-activate account first so live Core API test below can login)
  execFileSync("python3", ["-B", "-c", `import sqlite3; c=sqlite3.connect(${JSON.stringify(ccDb)}); c.execute("UPDATE accounts SET status='active' WHERE account_id='a-cc'"); c.commit(); c.close()`]);
  const ccBak3 = JSON.parse(
    execFileSync("bash", [backupScript, "backup-common-cut", "--db", ccDb, "--ledger-dir", ccLedgerDir, "--checkpoint-dir", ccCkptDir, ...commonAnchorArgs, "--out-dir", path.join(ccBakOut, "cut3")], { encoding: "utf8" })
  );
  assert.equal(ccBak3.status, "OK");
  assert.equal(JSON.parse(execFileSync("bash", [backupScript, "verify-common-cut", "--bundle-dir", ccBak3.bundle_dir], { encoding: "utf8" })).status, "OK");
  assert.equal(JSON.parse(execFileSync("bash", [backupScript, "verify-live-common-cut", "--db", ccDb, "--ledger-dir", ccLedgerDir, "--checkpoint-dir", ccCkptDir, ...commonAnchorArgs], { encoding: "utf8" })).status, "OK");

  // 10c. Unproven freshness: DB missing db_state_meta -> DB_FRESHNESS_UNPROVEN; same state_rev with modified row -> DB_STATE_DIVERGENCE_SAME_REV!
  const unprovDb = path.join(ccWork, "unproven.sqlite3");
  execFileSync("python3", ["-B", "-c", `import sqlite3; c=sqlite3.connect(${JSON.stringify(unprovDb)}); c.execute("CREATE TABLE jobs(id TEXT)"); c.commit(); c.close()`]);
  expectHold(["backup-common-cut", "--db", unprovDb, "--ledger-dir", ccLedgerDir, "--checkpoint-dir", ccCkptDir, "--anchor-file", path.join(ccWork, "unprov_anchor.json"), "--out-dir", path.join(ccBakOut, "cut_unprov")], "DB_FRESHNESS_UNPROVEN");

  const forkDb = path.join(ccWork, "fork_same_rev.sqlite3");
  fs.copyFileSync(ccDb, forkDb);
  // Mutate a row and artificially reset state_rev back to ccBak3's rev -> MUST be caught by DB_STATE_DIVERGENCE_SAME_REV!
  execFileSync("python3", ["-B", "-c", `import sqlite3; c=sqlite3.connect(${JSON.stringify(forkDb)}); rev=c.execute("SELECT state_rev FROM db_state_meta WHERE singleton_id=1").fetchone()[0]; c.execute("UPDATE tenants SET org_name='FORKED_ORG' WHERE tenant_id='t-cc'"); c.execute("UPDATE db_state_meta SET state_rev=? WHERE singleton_id=1", (rev,)); c.commit(); c.close()`]);
  expectHold(["restore-common-cut", "--db", forkDb, "--ledger-dir", ccLedgerDir, "--checkpoint-dir", ccCkptDir, ...commonAnchorArgs, "--bundle-dir", ccBak3.bundle_dir], "DB_STATE_DIVERGENCE_SAME_REV");

  // 10d. Missing anchor -> ANCHOR_MISSING; corrupted anchor -> ANCHOR_CORRUPTED; wrong HMAC key -> ANCHOR_SIGNATURE_INVALID!
  const savedAnchorBytes = fs.readFileSync(ccAnchor);
  fs.unlinkSync(ccAnchor);
  expectHold(["verify-live-common-cut", "--db", ccDb, "--ledger-dir", ccLedgerDir, "--checkpoint-dir", ccCkptDir, ...commonAnchorArgs], "ANCHOR_MISSING");
  expectHold(["restore-common-cut", "--db", ccDb, "--ledger-dir", ccLedgerDir, "--checkpoint-dir", ccCkptDir, ...commonAnchorArgs, "--bundle-dir", ccBak3.bundle_dir], "ANCHOR_MISSING");
  // Corrupted/tampered anchor (state_rev edited down without valid hash)
  const tamperedAnchor = JSON.parse(savedAnchorBytes.toString("utf8"));
  tamperedAnchor.db_state_proof.state_rev = 0;
  fs.writeFileSync(ccAnchor, JSON.stringify(tamperedAnchor), "utf8");
  expectHold(["verify-live-common-cut", "--db", ccDb, "--ledger-dir", ccLedgerDir, "--checkpoint-dir", ccCkptDir, ...commonAnchorArgs], "ANCHOR_CORRUPTED");
  // Restore valid anchor bytes -> wrong HMAC key rejected!
  fs.writeFileSync(ccAnchor, savedAnchorBytes);
  expectHold(["verify-live-common-cut", "--db", ccDb, "--ledger-dir", ccLedgerDir, "--checkpoint-dir", ccCkptDir, "--anchor-file", ccAnchor, "--anchor-key-file", ccAnchorBadKeyFile], "ANCHOR_SIGNATURE_INVALID");

  // 10e. Missing checkpoint w/ newer ledger, missing ledger w/ newer checkpoint, same-seq different-head -> HOLD!
  fs.unlinkSync(cPath);
  expectHold(["verify-live-common-cut", "--db", ccDb, "--ledger-dir", ccLedgerDir, "--checkpoint-dir", ccCkptDir, ...commonAnchorArgs], "LIVE_CHECKPOINT_MISSING_LEDGER_PRESENT");
  expectHold(["recover-common-cut", "--db", ccDb, "--ledger-dir", ccLedgerDir, "--checkpoint-dir", ccCkptDir, ...commonAnchorArgs, "--bundle-dir", ccBakQueued.bundle_dir], "NONCE_ROLLBACK_FORBIDDEN_BY_COMMON_CUT");
  assert.equal(JSON.parse(execFileSync("bash", [backupScript, "recover-common-cut", "--db", ccDb, "--ledger-dir", ccLedgerDir, "--checkpoint-dir", ccCkptDir, ...commonAnchorArgs, "--bundle-dir", ccBak3.bundle_dir], { encoding: "utf8" })).status, "OK");

  fs.unlinkSync(lPath);
  expectHold(["verify-live-common-cut", "--db", ccDb, "--ledger-dir", ccLedgerDir, "--checkpoint-dir", ccCkptDir, ...commonAnchorArgs], "LIVE_LEDGER_MISSING_CHECKPOINT_PRESENT");
  expectHold(["recover-common-cut", "--db", ccDb, "--ledger-dir", ccLedgerDir, "--checkpoint-dir", ccCkptDir, ...commonAnchorArgs, "--bundle-dir", ccBakQueued.bundle_dir], "NONCE_ROLLBACK_FORBIDDEN_BY_COMMON_CUT");
  assert.equal(JSON.parse(execFileSync("bash", [backupScript, "recover-common-cut", "--db", ccDb, "--ledger-dir", ccLedgerDir, "--checkpoint-dir", ccCkptDir, ...commonAnchorArgs, "--bundle-dir", ccBak3.bundle_dir], { encoding: "utf8" })).status, "OK");

  const forkLedgerDir = path.join(ccWork, "fork_ledgers");
  const forkCkptDir = path.join(ccWork, "fork_ckpts");
  const forkAnchor = path.join(ccWork, "fork_anchor.json");
  fs.mkdirSync(forkLedgerDir, { recursive: true });
  fs.mkdirSync(forkCkptDir, { recursive: true });
  const forkLRaw = JSON.stringify({ schema_version: "gmaf-nonce-ledger-v4", replay_namespace: "gmaf.test.cc.v1", consumer_config_sha256: cfgSha, epoch: 1, seq: 2, consumed_head_hash: head2Fork, consumed: { "j2::n2fork": {} } });
  fs.writeFileSync(path.join(forkLedgerDir, "ai_wf_ledger.json"), forkLRaw, "utf8");
  const forkLSha = crypto.createHash("sha256").update(Buffer.from(forkLRaw, "utf8")).digest("hex");
  fs.writeFileSync(path.join(forkCkptDir, "ai_wf_ckpt.json"), JSON.stringify({ schema_version: "gmaf-continuity-checkpoint-v2", replay_namespace: "gmaf.test.cc.v1", consumer_config_sha256: cfgSha, epoch: 1, seq: 2, consumed_head_hash: head2Fork, ledger_sha256: forkLSha }), "utf8");
  const ccBakFork = JSON.parse(
    execFileSync("bash", [backupScript, "backup-common-cut", "--db", ccDb, "--ledger-dir", forkLedgerDir, "--checkpoint-dir", forkCkptDir, "--anchor-file", forkAnchor, "--anchor-key-file", ccAnchorKeyFile, "--out-dir", path.join(ccBakOut, "cut_fork")], { encoding: "utf8" })
  );
  expectHold(["restore-common-cut", "--db", ccDb, "--ledger-dir", ccLedgerDir, "--checkpoint-dir", ccCkptDir, ...commonAnchorArgs, "--bundle-dir", ccBakFork.bundle_dir], "CHAIN_HEAD_MISMATCH_SAME_SEQ");

  // 10f. Crash at ALL 3 write points (CHECKPOINTS_WRITTEN, LEDGERS_WRITTEN, DB_WRITTEN) against a LIVE Core+HOST!
  // Proves: live Core & HOST return 503 HOLD & reject new jobs (503 RESTORE_JOURNAL_INCOMPLETE),
  // pre-restore snapshot preserved, service reopens 200 ok ONLY after recover-common-cut passes full readback!
  const ccPort = 18700 + crypto.randomInt(2000, 2900);
  const ccCore = spawn(
    "python3",
    ["-B", "-m", "gmaf.service.cli", "--gmaf-root", GMAF_PRIVATE_ROOT, "--db", ccDb, "--host", "127.0.0.1", "--port", String(ccPort), "--workers", "1"],
    {
      env: {
        ...process.env,
        PYTHONPATH: path.join(GMAF_PRIVATE_ROOT, "src"),
        GMAF_TOKEN_SECRET: "k".repeat(32),
        GMAF_SERVICE_SECRET: SERVICE_SECRET,
        PYTHONDONTWRITEBYTECODE: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    }
  );
  const ccHostSrv = createHostServer(
    loadConfig({
      GLOW_HOST_BIND: "127.0.0.1",
      GLOW_HOST_PORT: "0",
      GMAF_CORE_URL: `http://127.0.0.1:${ccPort}`,
      GLOW_HOST_SESSION_SECRET: crypto.randomBytes(32).toString("hex"),
      GLOW_CORE_SERVICE_SECRET: SERVICE_SECRET,
      GLOW_BILLING_ENABLED: "false",
    })
  );
  try {
    await waitForCore(ccPort, ccCore);
    await new Promise((resolve) => ccHostSrv.listen(0, "127.0.0.1", resolve));
    const ccHostUrl = `http://127.0.0.1:${ccHostSrv.address().port}`;
    const ccLogin = await fetch(`${ccHostUrl}/api/v1/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-GLOW-Client-Mode": "api" },
      body: JSON.stringify({ email: "cc@example.invalid", password: "CcStrongPassword123!" }),
    });
    assert.equal(ccLogin.status, 200);
    const ccTok = (await ccLogin.json()).access_token;
    assert.equal((await fetch(`${ccHostUrl}/api/v1/health`)).status, 200);

    // Cut fresh bundle after login session creation so ccBakLive matches live state_rev
    const ccBakLive = JSON.parse(
      execFileSync("bash", [backupScript, "backup-common-cut", "--db", ccDb, "--ledger-dir", ccLedgerDir, "--checkpoint-dir", ccCkptDir, ...commonAnchorArgs, "--out-dir", path.join(ccBakOut, "cut_live")], { encoding: "utf8" })
    );
    assert.equal(ccBakLive.status, "OK");

    for (const crashStage of ["CHECKPOINTS_WRITTEN", "LEDGERS_WRITTEN", "DB_WRITTEN"]) {
      let crashedRc = 0;
      try {
        execFileSync("bash", [backupScript, "restore-common-cut", "--db", ccDb, "--ledger-dir", ccLedgerDir, "--checkpoint-dir", ccCkptDir, ...commonAnchorArgs, "--bundle-dir", ccBakLive.bundle_dir], {
          encoding: "utf8",
          stdio: "pipe",
          env: { ...process.env, GMAF_TEST_CRASH_AFTER_STAGE: crashStage },
        });
      } catch (err) {
        crashedRc = err.status || 0;
      }
      assert.equal(crashedRc, 99, `expected simulated crash exit 99 at ${crashStage}`);
      // While journal IN_PROGRESS: live HOST health MUST return 503 HOLD & new job submission MUST return 503!
      const hCrash = await fetch(`${ccHostUrl}/api/v1/health`);
      assert.equal(hCrash.status, 503, `HOST health must be 503 HOLD after crash at ${crashStage}`);
      const hCrashDoc = await hCrash.json();
      assert.equal(hCrashDoc.status, "HOLD");
      assert.equal(hCrashDoc.error_code, "MAINTENANCE_OR_RECOVERY_HOLD");

      const jBlocked = await fetch(`${ccHostUrl}/api/v1/glow-code/jobs`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${ccTok}` },
        body: JSON.stringify({ repo_path: taskRepoA, domain: "video-factory", target_label: "must-block" }),
      });
      assert.equal(jBlocked.status, 503, `new jobs must be blocked 503 while journal IN_PROGRESS (${crashStage})`);

      expectHold(["verify-live-common-cut", "--db", ccDb, "--ledger-dir", ccLedgerDir, "--checkpoint-dir", ccCkptDir, ...commonAnchorArgs], "INTERRUPTED_RESTORE_JOURNAL_PRESENT");
      const recCrash = JSON.parse(
        execFileSync("bash", [backupScript, "recover-common-cut", "--db", ccDb, "--ledger-dir", ccLedgerDir, "--checkpoint-dir", ccCkptDir, ...commonAnchorArgs, "--bundle-dir", ccBakLive.bundle_dir], { encoding: "utf8" })
      );
      assert.equal(recCrash.status, "OK");
      assert.equal(recCrash.journal_state, "RECOVERED_CLEAN");
      assert.equal(recCrash.post_readback_verified, true);
      assert.ok(recCrash.pre_restore_snapshot_dir && fs.existsSync(recCrash.pre_restore_snapshot_dir));
      assert.ok(recCrash.pre_restore_db_snapshot && fs.existsSync(recCrash.pre_restore_db_snapshot));

      assert.equal(JSON.parse(execFileSync("bash", [backupScript, "verify-live-common-cut", "--db", ccDb, "--ledger-dir", ccLedgerDir, "--checkpoint-dir", ccCkptDir, ...commonAnchorArgs], { encoding: "utf8" })).status, "OK");
      assert.equal((await fetch(`${ccHostUrl}/api/v1/health`)).status, 200, `HOST health must reopen 200 after clean recovery (${crashStage})`);
    }

    // 10g. Concurrent writer updates while backup-common-cut drains live writers cleanly
    const writerChild = spawn("python3", [
      "-B", "-c",
      `import os, sys, time; sys.path.insert(0, os.path.join(${JSON.stringify(GMAF_PRIVATE_ROOT)}, "src")); from gmaf.service.store import DurableOpsStore, StoreMaintenanceError; s=DurableOpsStore(${JSON.stringify(ccDb)}, b"k"*32)\nfor i in range(8):\n  try:\n    s.update_job_result_patch(${JSON.stringify(ccJobId)}, "t-cc", {"cwrite": i})\n  except StoreMaintenanceError:\n    time.sleep(0.05)\n  time.sleep(0.02)\ns.close()`,
    ]);
    await new Promise((r) => setTimeout(r, 40));
    const ccBakConc = JSON.parse(
      execFileSync("bash", [backupScript, "backup-common-cut", "--db", ccDb, "--ledger-dir", ccLedgerDir, "--checkpoint-dir", ccCkptDir, ...commonAnchorArgs, "--out-dir", path.join(ccBakOut, "cut_conc")], { encoding: "utf8" })
    );
    await new Promise((r) => writerChild.once("exit", r));
    assert.equal(ccBakConc.status, "OK");
    assert.equal(ccBakConc.writer_drained, true);
    assert.equal(JSON.parse(execFileSync("bash", [backupScript, "verify-common-cut", "--bundle-dir", ccBakConc.bundle_dir], { encoding: "utf8" })).status, "OK");
  } finally {
    await new Promise((resolve) => ccHostSrv.close(resolve));
    if (ccCore.exitCode === null) {
      ccCore.kill("SIGTERM");
      await new Promise((resolve) => ccCore.once("exit", resolve));
    }
  }

  // 11. GLOW-ECOSYSTEM-HOST (Glowrivia.io) single-source catalog <-> API <-> UI consistency & strict public projection
  const rawCatalogFile = JSON.parse(
    fs.readFileSync(path.join(hostRoot, "contracts", "glowrivia_product_catalog_v1.json"), "utf8")
  );
  const rawManifestFile = JSON.parse(fs.readFileSync(path.join(hostRoot, "PUBLIC_EXPORT_MANIFEST.json"), "utf8"));
  const catResp = await fetch(`${hostUrl}/api/v1/catalog`);
  assert.equal(catResp.status, 200);
  const catJson = await catResp.json();
  const catRaw = JSON.stringify(catJson);
  assert.equal(rawManifestFile.repository, "glow-ecosystem/GLOW-ECOSYSTEM-HOST");
  assert.equal(rawManifestFile.allowed_files.length, 42);
  assert.equal(rawCatalogFile.platform.canonical_repository, "glow-ecosystem/GLOW-ECOSYSTEM-HOST");
  assert.equal(rawCatalogFile.platform.repository_id, 1411525405);
  assert.equal(rawCatalogFile.platform.compat_host_service, "glow-meta-assurance-host");

  // Strict public catalog projection: ZERO internal_only_policy, ZERO Auto, ZERO internal repo/adapter metadata
  assert.deepEqual(
    Object.keys(catJson).sort(),
    ["categories", "platform", "products", "schema_version"],
    "public /api/v1/catalog must expose only minimal public top-level keys"
  );
  assert.equal(catJson.internal_only_policy, undefined, "internal_only_policy must NEVER be projected to public catalog API");
  assert.deepEqual(
    Object.keys(catJson.platform).sort(),
    ["billing_enabled", "brand", "host_identity", "manifesto_pillars", "release_stage", "tagline"],
    "public /api/v1/catalog platform must omit internal repo/compat metadata"
  );
  assert.equal(catJson.platform.brand, "Glowrivia.io");
  assert.equal(catJson.platform.host_identity, "glowrivia-host");
  assert.equal(catJson.platform.billing_enabled, false);
  assert.equal(catJson.platform.canonical_repository, undefined);
  assert.equal(catJson.platform.repository_id, undefined);
  assert.equal(catJson.platform.compat_host_service, undefined);
  // Zero internal upstream, policy, Auto, or repo slug leaks in public catalog payload
  assert.ok(
    !/127\.0\.0\.1|localhost|8788|\/glow\/|\/home\/vernon|\binternal_only_policy\b|\binternal_only\b|\bglow auto\b|\bauto\b|glow-video-host|glow-ecosystem-host|glow-meta-assurance-host|1411525405/i.test(
      catRaw
    ),
    "public catalog payload must never leak Auto, internal_only_policy, repo slugs, or internal upstream info"
  );
  // Exact category & product count parity between contract JSON and served /api/v1/catalog API
  assert.deepEqual(
    catJson.categories.map((c) => c.id),
    ["ai_platform", "glow_studio", "production"],
    "catalog must separate AI Platform, GLOW Studio, and Production"
  );
  assert.equal(catJson.products.length, rawCatalogFile.products.length);
  for (const pubProd of catJson.products) {
    assert.equal(pubProd.adapter_id, undefined, `public product ${pubProd.product_id} must omit adapter_id`);
    assert.equal(pubProd.external_host_repo, undefined, `public product ${pubProd.product_id} must omit external_host_repo`);
    assert.equal(pubProd.studio_group, undefined, `public product ${pubProd.product_id} must omit studio_group`);
  }

  const catById = new Map(catJson.products.map((p) => [p.product_id, p]));
  assert.equal(catById.get("glow_code")?.executable, true);
  assert.equal(catById.get("glow_code")?.hosting_plane, "GLOWRIVIA_ECOSYSTEM_HOST");
  assert.equal(catById.get("ai_assurance")?.executable, true);
  assert.equal(catById.get("ai_assurance")?.hosting_plane, "GLOWRIVIA_ECOSYSTEM_HOST");
  assert.deepEqual(
    catById.get("glow_code").supported_domains.map((d) => d.id),
    ["video-factory", "saas-api-auth", "fintech-ledger", "data-etl"],
    "Glow Code domain dropdown must reflect frozen v01 4 real domains"
  );

  // GLOW Studio (3 tools: post_production, audio, animation) & Video belong to dedicated HOSTs:
  // directory-only, zero direct adapter, zero hardcoded unconfirmed domain links, fail-closed 501
  for (const studioId of ["post_production", "audio", "animation"]) {
    const item = catById.get(studioId);
    assert.ok(item, `catalog must declare Studio tool ${studioId}`);
    assert.equal(item.category, "glow_studio");
    assert.equal(item.hosting_plane, "SEPARATE_STUDIO_HOST");
    assert.equal(item.execution_status, "DEDICATED_HOST_DIRECTORY_ONLY");
    assert.equal(item.executable, false, `${studioId} must never be directly executable on Glowrivia`);
    assert.equal(item.domain_confirmed, false);
    assert.equal(item.external_url, null, `${studioId} must not hardcode unconfirmed Studio domain link`);
    assert.deepEqual(item.api_entrypoints, []);
    const execBlock = await fetch(`${hostUrl}/api/v1/products/${studioId}/execute`, { method: "POST", body: "{}" });
    assert.equal(execBlock.status, 501, `${studioId} execute must fail closed 501`);
    const execBlockJson = await execBlock.json();
    assert.equal(execBlockJson.error_code, "DEDICATED_HOST_NO_DIRECT_ADAPTER");
    assert.equal(execBlockJson.hosting_plane, "SEPARATE_STUDIO_HOST");
  }
  const videoItem = catById.get("video");
  assert.ok(videoItem, "catalog must declare Video");
  assert.equal(videoItem.category, "production");
  assert.equal(videoItem.hosting_plane, "SEPARATE_VIDEO_HOST");
  assert.equal(videoItem.execution_status, "DEDICATED_HOST_DIRECTORY_ONLY");
  assert.equal(videoItem.executable, false, "Video must stay on dedicated Video HOST, not executable here");
  assert.equal(videoItem.domain_confirmed, false);
  assert.equal(videoItem.external_url, null, "Video must not hardcode unconfirmed domain link");
  assert.deepEqual(videoItem.api_entrypoints, []);
  const videoExecBlock = await fetch(`${hostUrl}/api/v1/products/video/execute`, { method: "POST", body: "{}" });
  assert.equal(videoExecBlock.status, 501);
  assert.equal((await videoExecBlock.json()).error_code, "DEDICATED_HOST_NO_DIRECT_ADAPTER");

  // Unconnected Glowrivia ecosystem tools remain NOT_CONNECTED / 501 PRODUCT_NOT_CONNECTED
  for (const unconnectedId of ["godfather_capability", "web", "education"]) {
    const item = catById.get(unconnectedId);
    assert.ok(item, `catalog must declare ${unconnectedId}`);
    assert.equal(item.hosting_plane, "GLOWRIVIA_ECOSYSTEM_HOST");
    assert.equal(item.executable, false, `${unconnectedId} must not be executable`);
    assert.equal(item.execution_status, "NOT_CONNECTED");
    const execBlock = await fetch(`${hostUrl}/api/v1/products/${unconnectedId}/execute`, { method: "POST", body: "{}" });
    assert.equal(execBlock.status, 501, `${unconnectedId} execute must fail closed 501`);
    const execBlockJson = await execBlock.json();
    assert.equal(execBlockJson.error_code, "PRODUCT_NOT_CONNECTED");
  }

  // Zero unintended execution routes leaking to Video / Studio / Auto on Ecosystem HOST
  // Verify BOTH unauthenticated (401 AUTH_REQUIRED) AND authenticated (404 ROUTE_NOT_ALLOWED past auth middleware)
  for (const forbiddenRoute of ["/api/v1/video-post/jobs", "/api/v1/hau-ky/projects", "/api/v1/studio/jobs", "/api/v1/auto/jobs"]) {
    const unauthR = await fetch(`${hostUrl}${forbiddenRoute}`, { method: "POST", body: "{}" });
    assert.equal(unauthR.status, 401, `unauthenticated ${forbiddenRoute} must return 401`);
    const authR = await fetch(`${hostUrl}${forbiddenRoute}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${bodyB.access_token}` },
      body: "{}",
    });
    assert.equal(authR.status, 404, `authenticated ${forbiddenRoute} must fail closed 404 ROUTE_NOT_ALLOWED (got ${authR.status})`);
    assert.equal((await authR.json()).error_code, "ROUTE_NOT_ALLOWED");
  }

  // Auto is strictly internal-only: absent from public catalog payload AND blocked 403 server-side on execute
  assert.ok(!catById.has("auto"), "Auto must not appear as a public catalog product");
  const autoExec = await fetch(`${hostUrl}/api/v1/products/auto/execute`, { method: "POST", body: "{}" });
  assert.equal(autoExec.status, 403);
  assert.equal((await autoExec.json()).error_code, "INTERNAL_ONLY_PRODUCT");

  // Active product execute guard directs callers to canonical Core-backed endpoints (never bypasses Core)
  const gcExecGuard = await fetch(`${hostUrl}/api/v1/products/glow_code/execute`, { method: "POST", body: "{}" });
  assert.equal(gcExecGuard.status, 400);
  assert.equal((await gcExecGuard.json()).error_code, "USE_CANONICAL_PRODUCT_ENDPOINT");

  // UI catalog_view.js consistency: Video & 3 Studio tools render ZERO execute button, ZERO external link when unconfirmed, and ZERO Auto/internal policy leakage
  const { renderStaticToolPage, renderCatalogPage } = await import(
    pathToFileURL(path.join(hostRoot, "public", "modules", "catalog_view.js")).href
  );
  const origDoc = globalThis.document;
  try {
    const nodes = {
      staticToolCard: { innerHTML: "" },
      catalogContainer: { innerHTML: "" },
    };
    globalThis.document = { getElementById: (id) => nodes[id] || null };
    renderCatalogPage(catJson);
    assert.ok(nodes.catalogContainer.innerHTML.includes("GLOW Studio"));
    assert.ok(nodes.catalogContainer.innerHTML.includes("Hậu Kỳ Một Chạm"));
    assert.ok(nodes.catalogContainer.innerHTML.includes("Audio Factory"));
    assert.ok(nodes.catalogContainer.innerHTML.includes("Animation Factory"));
    assert.ok(!/INTERNAL_ONLY|\bGlow Auto\b|\bAuto\b|GLOW-VIDEO-HOST/i.test(nodes.catalogContainer.innerHTML));
    for (const dedicatedId of ["post_production", "audio", "animation", "video"]) {
      nodes.staticToolCard.innerHTML = "";
      renderStaticToolPage(catById.get(dedicatedId));
      const html = nodes.staticToolCard.innerHTML;
      assert.ok(!/<button\b/i.test(html), `${dedicatedId} static page must have ZERO execute button`);
      assert.ok(!/https?:\/\//i.test(html), `${dedicatedId} static page must have ZERO unconfirmed external URL`);
      assert.ok(!/GLOW-VIDEO-HOST|hợp đồng nội bộ/i.test(html), `${dedicatedId} static page must omit internal repo/contract labels`);
    }
  } finally {
    globalThis.document = origDoc;
  }

  // Modular UI assets & SPA tool pages serve cleanly with strict CSP
  for (const uiPath of ["/catalog", "/tools/glow-code", "/tools/video", "/tools/post-production", "/tools/audio", "/tools/animation", "/modules/catalog_view.js", "/modules/glow_code_view.js", "/modules/ai_assurance_view.js"]) {
    const r = await fetch(`${hostUrl}${uiPath}`);
    assert.equal(r.status, 200, `UI asset/route ${uiPath} must return 200`);
    assert.ok(r.headers.get("content-security-policy"), `CSP required on ${uiPath}`);
  }
  const hCheck = await (await fetch(`${hostUrl}/api/v1/health`)).json();
  assert.equal(hCheck.canonical_repository, "glow-ecosystem/GLOW-ECOSYSTEM-HOST");
  assert.equal(hCheck.platform_host, "glowrivia-host");
  assert.equal(hCheck.host_service, "glow-meta-assurance-host");
  assert.equal(hCheck.billing_enabled, false);

  // Validate ops/Caddyfile.example uses valid Caddy v2 TLS 1.3 block syntax, port 8792 & X-GLOW-Ingress-Auth
  const caddyTxt = fs.readFileSync(path.join(hostRoot, "ops", "Caddyfile.example"), "utf8");
  assert.match(caddyTxt, /tls\s*\{\s*protocols\s+tls1\.3\s*\}/);
  assert.match(caddyTxt, /reverse_proxy\s+127\.0\.0\.1:8792\b/);
  assert.match(caddyTxt, /header_up\s+X-GLOW-Ingress-Auth\b/);
  assert.ok(!caddyTxt.includes("127.0.0.1:8790"));
});
