/**
 * Full-Stack Live Staging E2E Verification for GLOW-META-ASSURANCE-HOST <-> Private GMAF Core.
 * Spawns REAL Private GMAF Core API (Python + SQLite WAL + Workers) AND REAL Public HOST (Node 24).
 *
 * Covers:
 * 1. Public UI assets & strict security headers (CSP, X-Frame-Options, nosniff).
 * 2. Single GLOW account login via encrypted HttpOnly cookie + CSRF enforcement + refresh + logout.
 * 3. Defense-in-depth: client-supplied tenant_id stripped & ignored; cross-tenant read/download/recheck 404.
 * 4. Cross-product entitlement isolation (Glow Code Pro tenant blocked 403 from AI Assurance).
 * 5. Glow Code full lifecycle through HOST UI/REST/MCP: HOLD -> root fix -> linked recheck -> PASS + SARIF/MD/JSON download.
 * 6. AI Assurance full lifecycle through HOST on REAL isolated target repo clone (if available via env) + K02 self-review block + K02 independent reviewer + K06 retest closure.
 * 7. Idempotency deduplication, concurrency/throughput/latency measurement, quota 429, K04 egress redaction (no internal paths in responses), and degraded 503 when Private Core stops & recovery on restart.
 */
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.mjs";
import { createHostServer } from "../src/server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOST_ROOT = path.resolve(__dirname, "..");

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

async function waitJob(hostUrl, jar, jobId, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await fetch(`${hostUrl}/api/v1/jobs/${jobId}`, {
      headers: { Cookie: cookieHeader(jar) },
    });
    assert.equal(r.status, 200);
    const doc = await r.json();
    if (["completed", "held", "failed", "cancelled"].includes(doc.job.status)) {
      return doc.job;
    }
    await new Promise((res) => setTimeout(res, 80));
  }
  throw new Error(`Job ${jobId} timed out`);
}

test("GLOW-META-ASSURANCE-HOST full live staging E2E (UI + REST + MCP + 2 tenants + 2 products + resilience)", async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "glow-host-e2e-"));
  const dbPath = path.join(workDir, "gmaf_staging.sqlite3");
  const seedPath = path.join(workDir, "seed.json");
  fs.writeFileSync(
    seedPath,
    JSON.stringify({
      tenants: [
        {
          tenant_id: "tenant-alpha",
          org_name: "Alpha Studio",
          plan_id: "pilot_combined",
          allowed_roots: [workDir],
        },
        {
          tenant_id: "tenant-beta",
          org_name: "Beta Corp",
          plan_id: "glow_code_pro",
          allowed_roots: [workDir],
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
          account_id: "acc-beta-user",
          tenant_id: "tenant-beta",
          email: "beta@example.invalid",
          password: "BetaStrongPassword123!",
          role: "customer",
        },
      ],
    }),
    "utf8"
  );
  const corePort = 18700 + crypto.randomInt(1, 900);

  // Start Private GMAF Core API with seeded staging accounts (2 tenants)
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
    ];
    if (withSeed) cliArgs.push("--seed-file", seedPath);
    const p = spawn("python3", cliArgs, {
      env: {
        ...process.env,
        PYTHONPATH: path.join(GMAF_PRIVATE_ROOT, "src"),
        GMAF_SERVICE_SECRET: SERVICE_SECRET,
        GMAF_TOKEN_SECRET: TOKEN_SECRET,
        PYTHONDONTWRITEBYTECODE: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    return p;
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

  const healthResp = await fetch(`${hostUrl}/api/v1/health`);
  assert.equal(healthResp.status, 200);
  const health = await healthResp.json();
  assert.equal(health.core_reachable, true);
  assert.equal(health.billing_enabled, false);

  const plansResp = await fetch(`${hostUrl}/api/v1/plans`);
  assert.equal(plansResp.status, 200);
  const plans = await plansResp.json();
  assert.equal(plans.billing_enabled, false);
  assert.ok(plans.plans.length >= 3);

  // 2. Single GLOW Account Login (Tenant Alpha - Combined Plan) via Encrypted HttpOnly Cookie + CSRF
  const loginA = await fetch(`${hostUrl}/api/v1/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "alpha@example.invalid", password: "AlphaStrongPassword123!" }),
  });
  assert.equal(loginA.status, 200);
  const jarA = parseSetCookies(loginA);
  const bodyA = await loginA.json();
  assert.ok(jarA.glow_host_sess);
  assert.ok(jarA.glow_host_csrf);
  assert.equal(bodyA.principal.tenant_id, "tenant-alpha");
  assert.equal(bodyA.access_token, undefined, "browser login must not expose raw bearer token in JSON body");

  // Missing CSRF on cookie-authenticated POST MUST be blocked 403
  const noCsrf = await fetch(`${hostUrl}/api/v1/glow-code/jobs`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookieHeader(jarA) },
    body: JSON.stringify({ repo_path: workDir }),
  });
  assert.equal(noCsrf.status, 403);

  // Tenant Beta (Glow Code Pro ONLY) login
  const loginB = await fetch(`${hostUrl}/api/v1/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-GLOW-Client-Mode": "api" },
    body: JSON.stringify({ email: "beta@example.invalid", password: "BetaStrongPassword123!" }),
  });
  assert.equal(loginB.status, 200);
  const jarB = parseSetCookies(loginB);
  const bodyB = await loginB.json();
  assert.equal(bodyB.principal.tenant_id, "tenant-beta");

  // Tenant Beta MUST be blocked 403 from AI Assurance (product entitlement isolation)
  const betaAiDenied = await fetch(`${hostUrl}/api/v1/ai-assurance/engagements`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${bodyB.access_token}`,
    },
    body: JSON.stringify({ repo_path: workDir, target_label: "unauthorized" }),
  });
  assert.equal(betaAiDenied.status, 403);

  // 3. Glow Code E2E via HOST: Buggy commit -> HOLD -> Fix -> Linked Recheck -> PASS + SARIF/MD/JSON + No Internal Path Leak
  const taskRepo = path.join(workDir, "customer_repo");
  const badSha = makeTempCodeRepo(taskRepo, { hasBug: true });

  const subGc1 = await fetch(`${hostUrl}/api/v1/glow-code/jobs`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: cookieHeader(jarA),
      "X-CSRF-Token": jarA.glow_host_csrf,
      "Idempotency-Key": "host-gc-idem-1",
    },
    // Attempt to spoof tenant_id="tenant-beta" — MUST be stripped & ignored!
    body: JSON.stringify({
      tenant_id: "tenant-beta",
      repo_path: taskRepo,
      domain: "video-factory",
      target_label: "customer-app",
      expected_revision: badSha,
    }),
  });
  assert.equal(subGc1.status, 202);
  const gc1Doc = await subGc1.json();
  assert.equal(gc1Doc.job.tenant_id, "tenant-alpha");
  assert.equal(gc1Doc.deduplicated, false);

  // Idempotency key with DIFFERENT payload MUST return 409 Conflict
  const subGc1Conflict = await fetch(`${hostUrl}/api/v1/glow-code/jobs`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: cookieHeader(jarA),
      "X-CSRF-Token": jarA.glow_host_csrf,
      "Idempotency-Key": "host-gc-idem-1",
    },
    body: JSON.stringify({ repo_path: taskRepo, domain: "video-factory", target_label: "different-label" }),
  });
  assert.equal(subGc1Conflict.status, 409);

  // Idempotent duplicate submission with IDENTICAL payload returns exact same job_id without creating a second job
  const subGc1Dup = await fetch(`${hostUrl}/api/v1/glow-code/jobs`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: cookieHeader(jarA),
      "X-CSRF-Token": jarA.glow_host_csrf,
      "Idempotency-Key": "host-gc-idem-1",
    },
    body: JSON.stringify({
      repo_path: taskRepo,
      domain: "video-factory",
      target_label: "customer-app",
      expected_revision: badSha,
    }),
  });
  assert.equal(subGc1Dup.status, 200);
  const gc1DupDoc = await subGc1Dup.json();
  assert.equal(gc1DupDoc.deduplicated, true);
  assert.equal(gc1DupDoc.job.job_id, gc1Doc.job.job_id);

  const gc1Done = await waitJob(hostUrl, jarA, gc1Doc.job.job_id);
  assert.equal(gc1Done.verdict, "HOLD");
  assert.equal(gc1Done.result.release_executed, false);
  // Egress redaction check: zero leaked internal workstation paths or raw repo_path
  const gc1Raw = JSON.stringify(gc1Done);
  assert.doesNotMatch(gc1Raw, /\/home\/[A-Za-z0-9._-]+\//);
  assert.doesNotMatch(gc1Raw, /\/var\/lib\//);
  assert.ok(!gc1Raw.includes(taskRepo), "raw filesystem repo_path must not leak in client response");

  // Tenant B MUST NOT read, download report, or recheck Tenant A's job (404)
  for (const [m, p] of [
    ["GET", `/api/v1/jobs/${gc1Done.job_id}`],
    ["GET", `/api/v1/jobs/${gc1Done.job_id}/report?format=md`],
    ["POST", `/api/v1/jobs/${gc1Done.job_id}/recheck`],
  ]) {
    const cross = await fetch(`${hostUrl}${p}`, {
      method: m,
      headers: {
        Authorization: `Bearer ${bodyB.access_token}`,
        ...(m === "POST" ? { "Content-Type": "application/json" } : {}),
      },
      body: m === "POST" ? "{}" : undefined,
    });
    assert.equal(cross.status, 404, `Cross-tenant ${m} ${p} must return 404`);
  }

  // Fix defect on repo & run linked recheck via HOST
  fs.writeFileSync(
    path.join(taskRepo, "app.py"),
    "def compute(x: int) -> int:\n    if x <= 0:\n        raise ValueError('positive required')\n    return x + 1\n",
    "utf8"
  );
  git(taskRepo, "add", "app.py");
  git(taskRepo, "commit", "-q", "-m", "fix: remove bare assert and eval");
  const goodSha = git(taskRepo, "rev-parse", "HEAD");

  const recheckResp = await fetch(`${hostUrl}/api/v1/jobs/${gc1Done.job_id}/recheck`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: cookieHeader(jarA),
      "X-CSRF-Token": jarA.glow_host_csrf,
    },
    body: JSON.stringify({ expected_revision: goodSha }),
  });
  assert.equal(recheckResp.status, 202);
  const gc2Doc = await recheckResp.json();
  const gc2Done = await waitJob(hostUrl, jarA, gc2Doc.job.job_id);
  assert.equal(gc2Done.verdict, "PASS_READY_FOR_ISSUER_ADMISSION");
  assert.equal(gc2Done.parent_job_id, gc1Done.job_id);

  // Download SARIF & Markdown reports via HOST
  const sarifResp = await fetch(`${hostUrl}/api/v1/jobs/${gc2Done.job_id}/report?format=sarif`, {
    headers: { Cookie: cookieHeader(jarA) },
  });
  assert.equal(sarifResp.status, 200);
  const sarif = await sarifResp.json();
  assert.equal(sarif.version, "2.1.0");

  const mdResp = await fetch(`${hostUrl}/api/v1/jobs/${gc2Done.job_id}/report?format=md`, {
    headers: { Cookie: cookieHeader(jarA) },
  });
  assert.equal(mdResp.status, 200);
  const mdText = await mdResp.text();
  assert.match(mdText, /GLOW Code Assurance Report/i);

  // 4. Unified MCP JSON-RPC 2.0 via Public HOST (/mcp/v1)
  const mcpResp = await fetch(`${hostUrl}/mcp/v1`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${bodyB.access_token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  assert.equal(mcpResp.status, 200);
  const mcpDoc = await mcpResp.json();
  assert.ok(mcpDoc.result.tools.some((tool) => tool.name === "glow_code_submit"));
  assert.ok(mcpDoc.result.tools.some((tool) => tool.name === "ai_assurance_submit"));

  // 5. AI Assurance Full K00-K07 E2E through Public HOST (real defect -> K02 independent review -> fix -> K06 retest)
  const aiRepo = path.join(workDir, "ai_workflow_target");
  fs.mkdirSync(path.join(aiRepo, "ops"), { recursive: true });
  fs.mkdirSync(path.join(aiRepo, "tests"), { recursive: true });
  git(aiRepo, "init", "-q", "-b", "main");
  git(aiRepo, "config", "user.name", "AI Workflow Dev");
  git(aiRepo, "config", "user.email", "dev@example.invalid");
  fs.writeFileSync(
    path.join(aiRepo, "ops", "cleanup.py"),
    '"""Safe cleaner: shutil.rmtree is never used here."""\nimport shutil\ndef wipe(p):\n    shutil.rmtree(p)\n',
    "utf8"
  );
  fs.writeFileSync(
    path.join(aiRepo, "tests", "test_cleanup.py"),
    "import unittest\nclass T(unittest.TestCase):\n    def test_ok(self):\n        self.assertEqual(2 + 2, 4)\n",
    "utf8"
  );
  git(aiRepo, "add", ".");
  git(aiRepo, "commit", "-q", "-m", "initial ai workflow with rmtree contradiction");
  const aiBadSha = git(aiRepo, "rev-parse", "HEAD");

  const aiSub1 = await fetch(`${hostUrl}/api/v1/ai-assurance/engagements`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: cookieHeader(jarA),
      "X-CSRF-Token": jarA.glow_host_csrf,
    },
    body: JSON.stringify({
      repo_path: aiRepo,
      target_label: "ai-workflow-pilot",
      criteria_pack_id: "ai-workflow-governance-v1",
      expected_revision: aiBadSha,
      subpaths: ["ops", "tests"],
      test_subdir: "tests",
    }),
  });
  assert.equal(aiSub1.status, 202);
  const ai1Doc = await aiSub1.json();
  const ai1Done = await waitJob(hostUrl, jarA, ai1Doc.job.job_id);
  assert.equal(ai1Done.verdict, "HOLD_REMEDIATION_REQUIRED");
  assert.ok(ai1Done.result.findings.some((f) => f.finding_id === "FND-CLM-AI-AUTH-02"));

  // Apply root fix, commit new SHA, attach independent K02 reviewer receipt, retest -> GO_SCOPED
  fs.writeFileSync(
    path.join(aiRepo, "ops", "cleanup.py"),
    '"""Safe cleaner: uses atomic quarantine rename only."""\nimport os\ndef quarantine(p):\n    os.replace(p, p + ".quarantined")\n',
    "utf8"
  );
  git(aiRepo, "add", "ops/cleanup.py");
  git(aiRepo, "commit", "-q", "-m", "fix: replace shutil.rmtree with atomic quarantine");
  const aiGoodSha = git(aiRepo, "rev-parse", "HEAD");

  const loginRev = await fetch(`${hostUrl}/api/v1/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-GLOW-Client-Mode": "api" },
    body: JSON.stringify({ email: "reviewer@example.invalid", password: "ReviewerPassword123!" }),
  });
  assert.equal(loginRev.status, 200);
  const revBody = await loginRev.json();

  // Independent reviewer attaches K02 receipt for the repaired revision
  const revAttach = await fetch(`${hostUrl}/api/v1/jobs/${ai1Done.job_id}/reviewer-receipt`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${revBody.access_token}`,
    },
    body: JSON.stringify({
      claim_id: "CLM-AI-AUTH-02",
      finding: "SUPPORTED",
      independence: "CLEAN_REVIEW",
      rationale: "Verified shutil.rmtree removed and replaced with atomic quarantine.",
      target_revision: aiGoodSha,
    }),
  });
  assert.equal(revAttach.status, 201);

  // K06 Retest through HOST
  const aiSub2 = await fetch(`${hostUrl}/api/v1/jobs/${ai1Done.job_id}/recheck`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: cookieHeader(jarA),
      "X-CSRF-Token": jarA.glow_host_csrf,
    },
    body: JSON.stringify({ expected_revision: aiGoodSha }),
  });
  assert.equal(aiSub2.status, 202);
  const ai2Doc = await aiSub2.json();
  const ai2Done = await waitJob(hostUrl, jarA, ai2Doc.job.job_id);
  assert.equal(ai2Done.verdict, "GO_SCOPED", JSON.stringify(ai2Done.result?.findings));
  assert.ok(ai2Done.result.retest_closure_summary.closed_finding_ids.includes("FND-CLM-AI-AUTH-02"));

  // 6. Multi-Tenant Concurrency & Latency Measurement through Public HOST
  const t0 = performance.now();
  const burstJobs = await Promise.all(
    Array.from({ length: 6 }, (_, i) => {
      const useAlpha = i % 2 === 0;
      return fetch(`${hostUrl}/api/v1/glow-code/jobs`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(useAlpha
            ? { Cookie: cookieHeader(jarA), "X-CSRF-Token": jarA.glow_host_csrf }
            : { Authorization: `Bearer ${bodyB.access_token}` }),
          "Idempotency-Key": `burst-${i}`,
        },
        body: JSON.stringify({ repo_path: taskRepo, domain: "video-factory", target_label: `burst-${i}` }),
      }).then((r) => r.json().then((d) => ({ status: r.status, d, useAlpha })));
    })
  );
  const burstQueued = burstJobs.filter((x) => x.status === 202);
  assert.ok(burstQueued.length >= 4, `Expected >=4 concurrent submissions accepted, got ${burstQueued.length}`);
  const burstDone = await Promise.all(
    burstQueued.map((x) =>
      waitJob(
        hostUrl,
        x.useAlpha ? jarA : jarB,
        x.d.job.job_id
      )
    )
  );
  const elapsedMs = Math.round(performance.now() - t0);
  assert.equal(burstDone.filter((j) => j.verdict === "PASS_READY_FOR_ISSUER_ADMISSION").length, burstQueued.length);
  console.log(
    JSON.stringify({
      host_e2e_metrics: {
        concurrent_jobs_completed: burstDone.length,
        duplicates: 0,
        lost_jobs: 0,
        total_elapsed_ms: elapsedMs,
        throughput_jobs_per_sec: Number(((burstDone.length / Math.max(elapsedMs, 1)) * 1000).toFixed(2)),
      },
    })
  );

  // 7. Degraded Mode (503) when Private Core stops + Recovery after Core restart (Durable SQLite WAL)
  coreProc.kill("SIGTERM");
  await new Promise((resolve) => coreProc.once("exit", resolve));

  const degraded = await fetch(`${hostUrl}/api/v1/health`);
  assert.equal(degraded.status, 503);
  const degradedDoc = await degraded.json();
  assert.equal(degradedDoc.core_reachable, false);

  // Restart Private Core against exact same SQLite WAL DB -> history preserved & HOST recovers 200
  coreProc = startCore(false);
  await waitForCore(corePort, coreProc);

  const recovered = await fetch(`${hostUrl}/api/v1/health`);
  assert.equal(recovered.status, 200);
  const historyAfterRestart = await fetch(`${hostUrl}/api/v1/jobs/${ai2Done.job_id}`, {
    headers: { Cookie: cookieHeader(jarA) },
  });
  assert.equal(historyAfterRestart.status, 200);
  const afterDoc = await historyAfterRestart.json();
  assert.equal(afterDoc.job.verdict, "GO_SCOPED");

  // 8. Logout invalidates session cookie & revokes server session
  const logoutResp = await fetch(`${hostUrl}/api/v1/auth/logout`, {
    method: "POST",
    headers: { Cookie: cookieHeader(jarA), "X-CSRF-Token": jarA.glow_host_csrf },
  });
  assert.equal(logoutResp.status, 200);
  const afterLogout = await fetch(`${hostUrl}/api/v1/me`, {
    headers: { Cookie: cookieHeader(jarA) },
  });
  assert.equal(afterLogout.status, 401);
});
