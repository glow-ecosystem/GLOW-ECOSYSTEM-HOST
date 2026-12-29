/**
 * GLOW Meta Assurance Console — Vanilla ES Module UI (Zero external libraries).
 * Communicates strictly with same-origin Public HOST API using encrypted HttpOnly
 * session cookies + X-CSRF-Token headers.
 */
const state = {
  csrfToken: null,
  principal: null,
  selectedJob: null,
  pollTimer: null,
};

const $ = (id) => document.getElementById(id);

function readCsrfCookie() {
  const m = document.cookie.match(/(?:^|;\s*)glow_host_csrf=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : state.csrfToken;
}

async function api(method, path, body = null, extraHeaders = {}) {
  const headers = { ...extraHeaders };
  if (body !== null) headers["Content-Type"] = "application/json";
  if (method !== "GET" && method !== "HEAD") {
    const csrf = readCsrfCookie();
    if (csrf) headers["X-CSRF-Token"] = csrf;
  }
  const resp = await fetch(path, {
    method,
    headers,
    credentials: "same-origin",
    body: body !== null ? JSON.stringify(body) : undefined,
  });
  const ct = resp.headers.get("content-type") || "";
  const data = ct.includes("json") ? await resp.json() : await resp.text();
  if (!resp.ok) {
    const msg = (data && (data.message || data.error_code)) || `HTTP ${resp.status}`;
    throw Object.assign(new Error(msg), { status: resp.status, data });
  }
  return data;
}

function escapeHtml(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function verdictPill(verdict) {
  const v = String(verdict || "PENDING");
  if (v.includes("GO") || v.includes("PASS")) return `<span class="pill pill-ok">${escapeHtml(v)}</span>`;
  if (v.includes("HOLD") || v.includes("BLOCK") || v.includes("FAIL")) return `<span class="pill pill-danger">${escapeHtml(v)}</span>`;
  return `<span class="pill pill-muted">${escapeHtml(v)}</span>`;
}

async function loadHealthAndPlans() {
  const badge = $("healthBadge");
  try {
    const h = await api("GET", "/api/v1/health");
    badge.textContent = h.core_reachable ? `Core Online · ${h.ai_provider_mode}` : "Core Degraded";
    badge.className = `pill ${h.core_reachable ? "pill-ok" : "pill-danger"}`;
  } catch {
    badge.textContent = "Core Unreachable (503)";
    badge.className = "pill pill-danger";
  }

  try {
    const p = await api("GET", "/api/v1/plans");
    const plans = p.plans || [];
    $("planGrid").innerHTML = plans
      .map(
        (pl) => `
        <div class="plan-card">
          <strong>${escapeHtml(pl.display_name || pl.plan_id)}</strong>
          <div class="muted">Products: ${escapeHtml((pl.products || []).join(", "))}</div>
          <div class="muted">Quota: ${escapeHtml(pl.monthly_job_quota)}/mo · Concurrency: ${escapeHtml(pl.max_concurrent_jobs)}</div>
        </div>`
      )
      .join("");
  } catch {
    // Non-fatal
  }
}

async function loadSession() {
  try {
    const me = await api("GET", "/api/v1/me");
    state.principal = me.principal;
    renderAuthenticated(me.principal);
    await Promise.all([refreshUsage(), loadCriteriaPacks(), refreshJobs()]);
  } catch {
    state.principal = null;
    $("loginView").classList.remove("hidden");
    $("appView").classList.add("hidden");
    $("userChip").classList.add("hidden");
  }
}

function renderAuthenticated(p) {
  $("loginView").classList.add("hidden");
  $("appView").classList.remove("hidden");
  $("userChip").classList.remove("hidden");
  $("userLabel").textContent = `${p.email} (${p.role})`;
  $("orgName").textContent = `${p.org_name} (${p.tenant_id})`;
  $("planBadge").textContent = `${p.role} · ${p.plan_id}`;
  $("entitlementBadges").innerHTML = (p.products || [])
    .map((prod) => `<span class="pill pill-info">${escapeHtml(prod)}</span>`)
    .join("");
}

async function refreshUsage() {
  try {
    const u = await api("GET", "/api/v1/usage");
    const estUsd = ((u.estimated_cost_millicents || 0) / 100000).toFixed(4);
    $("quotaMeter").textContent = `${u.jobs_this_month} / ${u.monthly_job_quota} jobs · Active ${u.active_jobs}/${u.max_concurrent_jobs} · Est. $${estUsd}`;
  } catch {
    // ignore
  }
}

async function loadCriteriaPacks() {
  try {
    const res = await api("GET", "/api/v1/criteria-packs");
    const sel = $("aiCriteriaPack");
    sel.innerHTML = (res.criteria_packs || [])
      .map(
        (cp) =>
          `<option value="${escapeHtml(cp.pack_id)}">${escapeHtml(cp.pack_id)} v${escapeHtml(cp.version)} (${escapeHtml(cp.domain)})</option>`
      )
      .join("");
  } catch {
    // ignore
  }
}

async function refreshJobs() {
  const prod = $("jobFilter").value;
  const qs = prod ? `?product=${encodeURIComponent(prod)}` : "";
  const data = await api("GET", `/api/v1/jobs${qs}`);
  const jobs = data.jobs || [];
  $("jobsTbody").innerHTML = jobs.length
    ? jobs
        .map(
          (j) => `
          <tr>
            <td><code>${escapeHtml(j.job_id)}</code></td>
            <td><span class="pill pill-info">${escapeHtml(j.product)}</span></td>
            <td>${escapeHtml(j.request_summary?.target_label || "—")}</td>
            <td>${escapeHtml(j.status)}</td>
            <td>${verdictPill(j.verdict)}</td>
            <td>${j.duration_ms != null ? `${j.duration_ms} ms` : "…"}</td>
            <td><button class="btn btn-ghost btn-sm inspect-btn" data-id="${escapeHtml(j.job_id)}" type="button">Inspect</button></td>
          </tr>`
        )
        .join("")
    : `<tr><td colspan="7" class="muted">No jobs submitted for this tenant yet.</td></tr>`;

  document.querySelectorAll(".inspect-btn").forEach((btn) => {
    btn.addEventListener("click", () => inspectJob(btn.dataset.id));
  });
}

async function inspectJob(jobId) {
  if (state.pollTimer) {
    clearTimeout(state.pollTimer);
    state.pollTimer = null;
  }
  const data = await api("GET", `/api/v1/jobs/${encodeURIComponent(jobId)}`);
  const j = data.job;
  state.selectedJob = j;
  $("jobDetailCard").classList.remove("hidden");
  $("detailTitle").textContent = `${j.job_id} — ${j.request_summary?.target_label || j.product}`;
  $("detailMeta").textContent = `Product: ${j.product} · Status: ${j.status} · Verdict: ${j.verdict || "PENDING"} · Tenant: ${j.tenant_id}`;
  $("claimCeilingBanner").innerHTML = `<strong>Honest Claim Ceiling:</strong> <code>${escapeHtml(
    j.claim_ceiling || "PENDING"
  )}</code> · Automated checks and independent review never grant automatic merge or production release.`;

  $("dlSarifBtn").classList.toggle("hidden", j.product !== "glow_code");
  const canReview =
    j.product === "ai_assurance" &&
    state.principal &&
    (state.principal.entitlements || []).includes("ai_assurance:review_submit");
  $("reviewerBox").classList.toggle("hidden", !canReview);

  const findings = j.result?.findings || j.result?.gate_findings || [];
  $("findingsBox").innerHTML = findings.length
    ? `<h3>Open Findings &amp; Root-Cause Remediation (${findings.length})</h3>` +
      findings
        .map(
          (f) => `
          <div class="finding-card">
            <h4>${escapeHtml(f.finding_id || f.code || "FINDING")} (${escapeHtml(f.severity || "P0")}) — ${escapeHtml(
            f.title || f.msg || ""
          )}</h4>
            ${
              f.recommended_root_fix?.length
                ? `<ul>${f.recommended_root_fix.map((s) => `<li>${escapeHtml(s)}</li>`).join("")}</ul>`
                : `<p class="muted">${escapeHtml(f.msg || f.closure_oracle || "")}</p>`
            }
          </div>`
        )
        .join("")
    : `<p class="muted">No open P0/P1 findings recorded in current job result.</p>`;

  const claims = j.result?.claim_assessments || [];
  $("claimsBox").innerHTML = claims.length
    ? `<h3>K05 Claim-by-Claim Evidence &amp; Counterevidence</h3>
       <div class="table-wrap"><table>
         <thead><tr><th>Claim</th><th>Dimension</th><th>Evaluator</th><th>Finding</th></tr></thead>
         <tbody>${claims
           .map(
             (c) => `<tr>
               <td><code>${escapeHtml(c.claim_id)}</code> — ${escapeHtml(c.title)}</td>
               <td>${escapeHtml(c.dimension)}</td>
               <td><code>${escapeHtml(c.evaluator_kind)}</code></td>
               <td>${verdictPill(c.finding)}</td>
             </tr>`
           )
           .join("")}</tbody>
       </table></div>`
    : "";

  if (j.status === "queued" || j.status === "running") {
    state.pollTimer = setTimeout(() => inspectJob(jobId), 400);
  } else {
    refreshJobs();
    refreshUsage();
  }
}

async function downloadReport(format) {
  if (!state.selectedJob) return;
  const id = state.selectedJob.job_id;
  const resp = await fetch(`/api/v1/jobs/${encodeURIComponent(id)}/report?format=${encodeURIComponent(format)}`, {
    credentials: "same-origin",
  });
  if (!resp.ok) return;
  const blob = await resp.blob();
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `${id}.${format === "md" ? "md" : format === "sarif" ? "sarif.json" : "json"}`;
  a.click();
  URL.revokeObjectURL(a.href);
}

// Event bindings
document.querySelectorAll(".tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.add("hidden"));
    tab.classList.add("active");
    $(`tab-${tab.dataset.tab}`).classList.remove("hidden");
  });
});

$("loginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("loginError").classList.add("hidden");
  try {
    const res = await api("POST", "/api/v1/auth/login", {
      email: $("loginEmail").value.trim(),
      password: $("loginPassword").value,
    });
    state.csrfToken = res.csrf_token;
    await loadSession();
  } catch (err) {
    $("loginError").textContent = err.message;
    $("loginError").classList.remove("hidden");
  }
});

$("logoutBtn").addEventListener("click", async () => {
  try {
    await api("POST", "/api/v1/auth/logout", {});
  } finally {
    state.principal = null;
    state.csrfToken = null;
    $("jobDetailCard").classList.add("hidden");
    await loadSession();
  }
});

$("glowCodeForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("gcMsg").textContent = "Submitting…";
  try {
    const headers = {};
    if ($("gcIdem").value.trim()) headers["Idempotency-Key"] = $("gcIdem").value.trim();
    const res = await api(
      "POST",
      "/api/v1/glow-code/jobs",
      {
        target_label: $("gcLabel").value.trim(),
        domain: $("gcDomain").value,
        repo_path: $("gcRepoPath").value.trim(),
        expected_revision: $("gcRevision").value.trim() || null,
      },
      headers
    );
    $("gcMsg").textContent = `Queued ${res.job.job_id}${res.deduplicated ? " (deduplicated)" : ""}`;
    await inspectJob(res.job.job_id);
  } catch (err) {
    $("gcMsg").textContent = `Error: ${err.message}`;
  }
});

$("aiForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("aiMsg").textContent = "Submitting…";
  try {
    const headers = {};
    if ($("aiIdem").value.trim()) headers["Idempotency-Key"] = $("aiIdem").value.trim();
    const subpaths = $("aiSubpaths")
      .value.split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const res = await api(
      "POST",
      "/api/v1/ai-assurance/engagements",
      {
        target_label: $("aiLabel").value.trim(),
        criteria_pack_id: $("aiCriteriaPack").value,
        repo_path: $("aiRepoPath").value.trim(),
        subpaths: subpaths.length ? subpaths : ["."],
        test_subdir: $("aiTestSubdir").value.trim() || null,
        expected_revision: $("aiRevision").value.trim() || null,
      },
      headers
    );
    $("aiMsg").textContent = `Queued ${res.job.job_id}${res.deduplicated ? " (deduplicated)" : ""}`;
    await inspectJob(res.job.job_id);
  } catch (err) {
    $("aiMsg").textContent = `Error: ${err.message}`;
  }
});

$("reviewerForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!state.selectedJob) return;
  $("revMsg").textContent = "Attaching…";
  try {
    await api("POST", `/api/v1/jobs/${encodeURIComponent(state.selectedJob.job_id)}/reviewer-receipt`, {
      claim_id: $("revClaimId").value.trim(),
      finding: $("revFinding").value,
      rationale: $("revRationale").value.trim(),
    });
    $("revMsg").textContent = "K02 independent reviewer receipt recorded.";
  } catch (err) {
    $("revMsg").textContent = `Blocked: ${err.message}`;
  }
});

$("recheckBtn").addEventListener("click", async () => {
  if (!state.selectedJob) return;
  const res = await api("POST", `/api/v1/jobs/${encodeURIComponent(state.selectedJob.job_id)}/recheck`, {});
  await inspectJob(res.job.job_id);
});

$("dlJsonBtn").addEventListener("click", () => downloadReport("json"));
$("dlMdBtn").addEventListener("click", () => downloadReport("md"));
$("dlSarifBtn").addEventListener("click", () => downloadReport("sarif"));
$("refreshJobsBtn").addEventListener("click", refreshJobs);
$("jobFilter").addEventListener("change", refreshJobs);

loadHealthAndPlans();
loadSession();
