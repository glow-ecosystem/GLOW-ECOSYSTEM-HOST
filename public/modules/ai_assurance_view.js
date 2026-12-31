/**
 * Dedicated AI Assurance (K00–K07) UI Module — strictly backed by Private Core APIs.
 */
function escapeHtml(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function initAiAssuranceView({ product, api, onJobSubmitted }) {
  const summaryEl = document.getElementById("aiSummary");
  const gapsBox = document.getElementById("aiGapsBox");
  const form = document.getElementById("aiForm");
  const msgEl = document.getElementById("aiMsg");

  if (product) {
    if (summaryEl) summaryEl.textContent = product.summary;
    if (gapsBox) {
      const gaps = (product.declared_gaps || []).map((g) => `<li>${escapeHtml(g)}</li>`).join("");
      gapsBox.innerHTML = `
        <strong>Hợp đồng &amp; giới hạn minh bạch (AI Assurance K00–K07):</strong>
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
      msgEl.textContent = "Đang khởi tạo phiên AI Assurance…";
      try {
        const headers = {};
        const idemVal = document.getElementById("aiIdem").value.trim();
        if (idemVal) headers["Idempotency-Key"] = idemVal;
        const subpaths = document
          .getElementById("aiSubpaths")
          .value.split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        const res = await api(
          "POST",
          "/api/v1/ai-assurance/engagements",
          {
            target_label: document.getElementById("aiLabel").value.trim(),
            criteria_pack_id: document.getElementById("aiCriteriaPack").value,
            repo_path: document.getElementById("aiRepoPath").value.trim(),
            subpaths: subpaths.length ? subpaths : ["."],
            test_subdir: document.getElementById("aiTestSubdir").value.trim() || null,
            expected_revision: document.getElementById("aiRevision").value.trim() || null,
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

export async function refreshCriteriaPacks(api) {
  const sel = document.getElementById("aiCriteriaPack");
  if (!sel) return;
  try {
    const res = await api("GET", "/api/v1/criteria-packs");
    sel.innerHTML = (res.criteria_packs || [])
      .map(
        (cp) =>
          `<option value="${escapeHtml(cp.pack_id)}">${escapeHtml(cp.pack_id)} v${escapeHtml(cp.version)} (${escapeHtml(cp.domain)})</option>`
      )
      .join("");
  } catch {
    sel.innerHTML = `
      <option value="ai-workflow-governance-v1">ai-workflow-governance-v1 (cần đăng nhập để đồng bộ Core)</option>
      <option value="glow-factory-assurance-v1">glow-factory-assurance-v1 (cần đăng nhập để đồng bộ Core)</option>`;
  }
}

export function setAiAssuranceAuthState(principal) {
  const notice = document.getElementById("aiAuthNotice");
  const submitBtn = document.getElementById("aiSubmitBtn");
  const signedIn = Boolean(principal);
  if (notice) notice.classList.toggle("hidden", signedIn);
  if (submitBtn) submitBtn.disabled = !signedIn;
}
