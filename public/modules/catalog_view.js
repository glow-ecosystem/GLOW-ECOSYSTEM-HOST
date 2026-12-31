/**
 * Shared Catalog, Homepage & Static Unconnected Tool View Renderer.
 * Reads exclusively from single-source `/api/v1/catalog` payload.
 */
function escapeHtml(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function statusPill(prod) {
  if (prod.executable) {
    return `<span class="pill pill-ok">ĐANG THỰC THI · ENFORCED</span>`;
  }
  return `<span class="pill pill-muted">CHƯA ĐẤU NỐI · KHÓA THỰC THI</span>`;
}

export function renderManifestoAndHomePreview(catalog) {
  const manifestoEl = document.getElementById("manifestoGrid");
  const previewEl = document.getElementById("homeCategoryPreview");
  if (!catalog) return;

  if (manifestoEl) {
    const pillars = catalog.platform?.manifesto_pillars || [];
    manifestoEl.innerHTML = pillars
      .map(
        (p) => `
        <article class="pillar-card">
          <h3>${escapeHtml(p.title)}</h3>
          <p>${escapeHtml(p.summary)}</p>
        </article>`
      )
      .join("");
  }

  if (previewEl) {
    const categories = catalog.categories || [];
    const products = catalog.products || [];
    previewEl.innerHTML = categories
      .map((cat) => {
        const items = products.filter((p) => p.category === cat.id);
        const activeCount = items.filter((p) => p.executable).length;
        return `
        <article class="card">
          <div class="tool-card-top">
            <h3>${escapeHtml(cat.name)}</h3>
            <span class="pill ${activeCount > 0 ? "pill-ok" : "pill-muted"}">${activeCount}/${items.length} đang thực thi</span>
          </div>
          <p class="muted" style="margin: 0.45rem 0 0.85rem;">${escapeHtml(cat.description)}</p>
          <div class="badges">
            ${items
              .map(
                (p) =>
                  `<a class="pill ${p.executable ? "pill-info" : "pill-muted"}" href="${escapeHtml(p.ui_route)}">${escapeHtml(p.name)}</a>`
              )
              .join("")}
          </div>
        </article>`;
      })
      .join("");
  }
}

export function renderCatalogPage(catalog) {
  const container = document.getElementById("catalogContainer");
  const internalBanner = document.getElementById("internalPolicyBanner");
  if (!catalog || !container) return;

  const categories = catalog.categories || [];
  const products = catalog.products || [];

  container.innerHTML = categories
    .map((cat) => {
      const items = products.filter((p) => p.category === cat.id);
      return `
      <section class="category-block">
        <div class="category-head">
          <h2>${escapeHtml(cat.name)}</h2>
          <span class="muted">${escapeHtml(cat.description)}</span>
        </div>
        <div class="grid-3">
          ${items
            .map(
              (prod) => `
            <article class="tool-card ${prod.executable ? "tool-card-active" : ""}">
              <div>
                <div class="tool-card-top">
                  <h3>${escapeHtml(prod.name)}</h3>
                  ${statusPill(prod)}
                </div>
                <p>${escapeHtml(prod.summary)}</p>
              </div>
              <div class="tool-card-foot">
                <span class="muted">${prod.executable ? "Adapter đã kích hoạt" : "Chỉ đọc trạng thái"}</span>
                <a class="btn ${prod.executable ? "btn-primary" : "btn-ghost"} btn-sm" href="${escapeHtml(prod.ui_route)}">
                  ${prod.executable ? "Mở công cụ →" : "Xem trạng thái →"}
                </a>
              </div>
            </article>`
            )
            .join("")}
        </div>
      </section>`;
    })
    .join("");

  if (internalBanner) {
    const internals = catalog.internal_only_policy?.products || [];
    internalBanner.innerHTML = internals.length
      ? `<strong>Chính sách nội bộ:</strong> ` +
        internals
          .map(
            (i) =>
              `<span class="pill pill-warn">${escapeHtml(i.name)} · INTERNAL_ONLY</span> ${escapeHtml(i.notice)}`
          )
          .join(" ")
      : "";
  }
}

export function renderStaticToolPage(product) {
  const el = document.getElementById("staticToolCard");
  if (!el || !product) return;
  const gaps = (product.declared_gaps || [])
    .map((g) => `<li>${escapeHtml(g)}</li>`)
    .join("");

  el.innerHTML = `
    <div class="panel-head">
      <div>
        <div class="eyebrow-row">
          ${statusPill(product)}
          <span class="pill pill-muted">Danh mục: ${escapeHtml(product.category)}</span>
        </div>
        <h1>${escapeHtml(product.name)}</h1>
        <p class="muted">${escapeHtml(product.summary)}</p>
      </div>
      <a class="btn btn-ghost btn-sm" href="#/catalog">← Quay lại Danh mục</a>
    </div>
    <div class="ceiling-banner">
      <strong>Trần tuyên bố (Claim Ceiling):</strong> <code>${escapeHtml(product.claim_ceiling)}</code><br/>
      Công cụ này hiện <strong>chưa đấu nối</strong> vào Glowrivia Host v1 nên nút thực thi bị khóa (API trả <code>501 PRODUCT_NOT_CONNECTED</code>).
      Host không tự cấp quyền và không công khai thông tin upstream nội bộ.
    </div>
    <div class="actions">
      <button class="btn btn-disabled" type="button" disabled>Chưa đấu nối — chưa cho thực thi</button>
      <a class="btn btn-ghost btn-sm" href="#/tools/glow-code">Chuyển sang Glow Code</a>
      <a class="btn btn-ghost btn-sm" href="#/tools/ai-assurance">Chuyển sang AI Assurance</a>
    </div>
    ${gaps ? `<div class="gaps-box"><strong>Phạm vi &amp; Khoảng trống đã công bố:</strong><ul>${gaps}</ul></div>` : ""}
  `;
}

export function renderPlansTruthfully(containerId, plansPayload) {
  const el = document.getElementById(containerId);
  if (!el) return;
  const plans = plansPayload?.plans || [];
  el.innerHTML = plans
    .map((pl) => {
      const daily = pl.daily_job_limit ?? "—";
      const conc = pl.max_concurrent_jobs ?? "—";
      const propMonthly =
        typeof pl.proposed_monthly_job_quota === "object"
          ? pl.proposed_monthly_job_quota.value
          : pl.monthly_job_quota ?? "—";
      const propRet =
        typeof pl.proposed_retention_days === "object"
          ? pl.proposed_retention_days.value
          : pl.retention_days ?? "—";
      return `
      <div class="plan-card">
        <strong>${escapeHtml(pl.display_name || pl.plan_id)}</strong>
        <div class="plan-line"><span>Sản phẩm (Enforced)</span><code>${escapeHtml((pl.products || []).join(", "))}</code></div>
        <div class="plan-line"><span>Hạn mức ngày (Enforced)</span><span>${escapeHtml(daily)} jobs/ngày</span></div>
        <div class="plan-line"><span>Chạy đồng thời (Enforced)</span><span>${escapeHtml(conc)} jobs</span></div>
        <div class="plan-proposed">
          Đề xuất (PROPOSED_NOT_ENFORCED): ${escapeHtml(propMonthly)}/tháng · Lưu ${escapeHtml(propRet)} ngày ·
          Total Cost: <code>${escapeHtml(pl.total_cost_usd || "UNKNOWN")}</code> · Billing: <code>OFF</code>
        </div>
      </div>`;
    })
    .join("");
}
