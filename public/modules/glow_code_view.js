/**
 * Dedicated Glow Code UI Module — strictly synced from single-source catalog.
 * Fixes domain dropdown to frozen v01's 4 real domains (`video-factory`,
 * `saas-api-auth`, `fintech-ledger`, `data-etl`) and renders honest declared gaps.
 */
function escapeHtml(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function initGlowCodeView({ product, api, onJobSubmitted }) {
  const summaryEl = document.getElementById("gcSummary");
  const domainSel = document.getElementById("gcDomain");
  const gapsBox = document.getElementById("gcGapsBox");
  const form = document.getElementById("glowCodeForm");
  const msgEl = document.getElementById("gcMsg");

  if (product) {
    if (summaryEl) summaryEl.textContent = product.summary;
    if (domainSel) {
      const domains = product.supported_domains || [];
      domainSel.innerHTML = domains
        .map((d) => `<option value="${escapeHtml(d.id)}">${escapeHtml(d.label || d.id)}</option>`)
        .join("");
    }
    if (gapsBox) {
      const gaps = (product.declared_gaps || []).map((g) => `<li>${escapeHtml(g)}</li>`).join("");
      gapsBox.innerHTML = `
        <strong>Hợp đồng &amp; giới hạn minh bạch (Glow Code):</strong>
        <ul>
          <li>Trần tuyên bố: <code>${escapeHtml(product.claim_ceiling)}</code></li>
          ${gaps}
        </ul>`;
    }
  }

  if (form && !form.dataset.bound) {
    form.dataset.bound = "1";
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      msgEl.textContent = "Đang gửi phiên kiểm định…";
      try {
        const headers = {};
        const idemVal = document.getElementById("gcIdem").value.trim();
        if (idemVal) headers["Idempotency-Key"] = idemVal;
        const res = await api(
          "POST",
          "/api/v1/glow-code/jobs",
          {
            target_label: document.getElementById("gcLabel").value.trim(),
            domain: domainSel.value,
            repo_path: document.getElementById("gcRepoPath").value.trim(),
            expected_revision: document.getElementById("gcRevision").value.trim() || null,
          },
          headers
        );
        msgEl.textContent = `Đã xếp hàng ${res.job.job_id}${res.deduplicated ? " (deduplicated)" : ""}`;
        await onJobSubmitted(res.job.job_id);
      } catch (err) {
        msgEl.textContent = `Lỗi: ${err.message}`;
      }
    });
  }
}

export function setGlowCodeAuthState(principal) {
  const notice = document.getElementById("gcAuthNotice");
  const submitBtn = document.getElementById("gcSubmitBtn");
  const signedIn = Boolean(principal);
  if (notice) notice.classList.toggle("hidden", signedIn);
  if (submitBtn) submitBtn.disabled = !signedIn;
}
