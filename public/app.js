/**
 * Glowrivia.io Shared Public Host UI Controller (Vanilla ES Module · 0 External Deps).
 * Separates shared routing, session/CSRF handling, and truthful quota display
 * from per-product UI adapter modules.
 */
import {
  renderCatalogPage,
  renderManifestoAndHomePreview,
  renderPlansTruthfully,
  renderStaticToolPage,
} from "./modules/catalog_view.js";
import { initGlowCodeView, setGlowCodeAuthState } from "./modules/glow_code_view.js";
import {
  initAiAssuranceView,
  refreshCriteriaPacks,
  setAiAssuranceAuthState,
} from "./modules/ai_assurance_view.js";

const state = {
  csrfToken: null,
  principal: null,
  catalog: null,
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

function resolveCurrentRoute() {
  const rawHash = window.location.hash.replace(/^#/, "").trim();
  const rawPath = window.location.pathname;
  const route = rawHash || (rawPath !== "/" && rawPath !== "/index.html" ? rawPath : "/");
  if (route === "/" || route === "") return { view: "home", nav: "home" };
  if (route === "/catalog") return { view: "catalog", nav: "catalog" };
  if (route === "/signin") return { view: "signin", nav: "" };
  if (route === "/console" || route === "/console/jobs") return { view: "jobs", nav: "jobs" };
  const toolMatch = route.match(/^\/tools\/([a-z0-9-]+)$/);
  if (toolMatch) {
    const slug = toolMatch[1];
    if (slug === "glow-code") return { view: "tool-glow-code", nav: "tool-glow-code", slug };
    if (slug === "ai-assurance") return { view: "tool-ai-assurance", nav: "tool-ai-assurance", slug };
    return { view: "tool-static", nav: "catalog", slug };
  }
  return { view: "home", nav: "home" };
}

function renderRoute() {
  const r = resolveCurrentRoute();
  document.querySelectorAll(".page-view").forEach((el) => el.classList.add("hidden"));
  document.querySelectorAll(".nav-link").forEach((el) => {
    el.classList.toggle("active", el.dataset.route === r.nav);
  });

  const showTenantBar = Boolean(
    state.principal && (r.view === "tool-glow-code" || r.view === "tool-ai-assurance" || r.view === "jobs")
  );
  $("tenantSummaryBar").classList.toggle("hidden", !showTenantBar);

  if (r.view === "tool-static") {
    const prod = (state.catalog?.products || []).find((p) => p.slug === r.slug || p.product_id === r.slug);
    if (prod) {
      renderStaticToolPage(prod);
      $("view-tool-static").classList.remove("hidden");
    } else {
      $("view-catalog").classList.remove("hidden");
    }
    return;
  }

  const targetEl = $(`view-${r.view}`);
  if (targetEl) targetEl.classList.remove("hidden");
}

function syncAuthUI() {
  const p = state.principal;
  const signedIn = Boolean(p);
  $("signInNavBtn").classList.toggle("hidden", signedIn);
  $("userChip").classList.toggle("hidden", !signedIn);
  $("jobsAuthNotice").classList.toggle("hidden", signedIn);
  $("jobsContent").classList.toggle("hidden", !signedIn);

  if (signedIn) {
    $("userLabel").textContent = `${p.email} (${p.role})`;
    $("orgName").textContent = `${p.org_name} (${p.tenant_id})`;
    $("planBadge").textContent = `${p.role} · ${p.plan_id}`;
    $("entitlementBadges").innerHTML = (p.products || [])
      .map((prod) => `<span class="pill pill-info">${escapeHtml(prod)}</span>`)
      .join("");
  }

  setGlowCodeAuthState(p);
  setAiAssuranceAuthState(p);
  renderRoute();
}

async function loadHealthCatalogAndPlans() {
  const badge = $("healthBadge");
  try {
    const h = await api("GET", "/api/v1/health");
    badge.textContent = h.core_reachable && h.sandbox_ready ? "Core Online · Sandbox Ready" : "Core Degraded (HOLD)";
    badge.className = `pill ${h.core_reachable && h.sandbox_ready ? "pill-ok" : "pill-danger"}`;
  } catch {
    badge.textContent = "Core Unreachable (503)";
    badge.className = "pill pill-danger";
  }

  try {
    const cat = await api("GET", "/api/v1/catalog");
    state.catalog = cat;
    renderManifestoAndHomePreview(cat);
    renderCatalogPage(cat);
    const gcProd = (cat.products || []).find((p) => p.product_id === "glow_code");
    const aiProd = (cat.products || []).find((p) => p.product_id === "ai_assurance");
    initGlowCodeView({
      product: gcProd,
      api,
      onJobSubmitted: async (jobId) => {
        window.location.hash = "#/console/jobs";
        await inspectJob(jobId);
      },
    });
    initAiAssuranceView({
      product: aiProd,
      api,
      onJobSubmitted: async (jobId) => {
        window.location.hash = "#/console/jobs";
        await inspectJob(jobId);
      },
    });
    renderRoute();
  } catch {
    // Non-fatal
  }

  try {
    const plansPayload = await api("GET", "/api/v1/plans");
    renderPlansTruthfully("homePlanGrid", plansPayload);
    renderPlansTruthfully("planGrid", plansPayload);
  } catch {
    // Non-fatal
  }
}

async function refreshUsage() {
  try {
    const u = await api("GET", "/api/v1/usage");
    $("quotaMeter").textContent = `${u.daily_jobs_used ?? 0} / ${u.daily_job_limit ?? "—"} hôm nay · Đang chạy ${u.inflight_jobs ?? 0}/${u.max_concurrent_jobs ?? "—"} · Total Cost: UNKNOWN`;
  } catch {
    // ignore
  }
}

async function refreshJobs() {
  if (!state.principal) return;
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
            <td><button class="btn btn-ghost btn-sm inspect-btn" data-id="${escapeHtml(j.job_id)}" type="button">Chi tiết</button></td>
          </tr>`
        )
        .join("")
    : `<tr><td colspan="7" class="muted">Chưa có job nào thuộc tenant này.</td></tr>`;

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
  $("claimCeilingBanner").innerHTML = `<strong>Trần tuyên bố (Honest Claim Ceiling):</strong> <code>${escapeHtml(
    j.claim_ceiling || "PENDING"
  )}</code> · Kiểm định tự động không bao giờ tự cấp quyền merge hay phát hành production.`;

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
    : `<p class="muted">Không có finding P0/P1 đang mở trong kết quả hiện tại.</p>`;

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

async function loadSession() {
  try {
    const me = await api("GET", "/api/v1/me");
    state.principal = me.principal;
    syncAuthUI();
    await Promise.all([refreshUsage(), refreshCriteriaPacks(api), refreshJobs()]);
  } catch {
    state.principal = null;
    syncAuthUI();
    await refreshCriteriaPacks(api);
  }
}

window.addEventListener("hashchange", renderRoute);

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
    window.location.hash = "#/tools/glow-code";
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
    window.location.hash = "#/";
  }
});

$("reviewerForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!state.selectedJob) return;
  $("revMsg").textContent = "Đang xác minh chữ ký Ed25519…";
  try {
    const envelope = JSON.parse($("revEnvelope").value.trim());
    await api("POST", `/api/v1/jobs/${encodeURIComponent(state.selectedJob.job_id)}/reviewer-receipt`, envelope);
    $("revMsg").textContent = "Đã xác minh & đính kèm biên nhận K02 độc lập.";
  } catch (err) {
    $("revMsg").textContent = `Từ chối: ${err.message}`;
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

loadHealthCatalogAndPlans();
loadSession();
renderRoute();
