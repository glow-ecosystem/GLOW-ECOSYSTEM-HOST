/**
 * Shared Catalog, Homepage & Ecosystem Directory / Static Tool View Renderer.
 * Reads exclusively from single-source `/api/v1/catalog` payload.
 *
 * Boundary Rules:
 * - Directly executable tools on Glowrivia (`ACTIVE_ENFORCED`): Glow Code & GLOW AI Assurance.
 * - Specialized dedicated-HOST tools (`SEPARATE_STUDIO_HOST`, `SEPARATE_VIDEO_HOST`):
 *   introduced in their ecosystem position ONLY — ZERO direct execute button, ZERO direct adapter,
 *   and external links rendered ONLY when `domain_confirmed === true` and `external_url` is set.
 * - Unconnected tools (`NOT_CONNECTED`): status-only page with execution locked (`501`).
 */
function escapeHtml(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function isDedicatedExternalHost(prod) {
  return prod.hosting_plane === "SEPARATE_STUDIO_HOST" || prod.hosting_plane === "SEPARATE_VIDEO_HOST";
}

function statusPill(prod) {
  if (prod.executable) {
    return `<span class="pill pill-ok">THỰC THI TRỰC TIẾP · ENFORCED</span>`;
  }
  if (prod.hosting_plane === "SEPARATE_STUDIO_HOST") {
    return `<span class="pill pill-info">HOST STUDIO RIÊNG · GIỚI THIỆU</span>`;
  }
  if (prod.hosting_plane === "SEPARATE_VIDEO_HOST") {
    return `<span class="pill pill-info">HOST VIDEO RIÊNG · GIỚI THIỆU</span>`;
  }
  return `<span class="pill pill-muted">CHƯA ĐẤU NỐI · KHÓA THỰC THI</span>`;
}

function categorySummaryBadge(cat, items) {
  const activeCount = items.filter((p) => p.executable).length;
  const dedicatedCount = items.filter(isDedicatedExternalHost).length;
  if (activeCount > 0) {
    return `<span class="pill pill-ok">${activeCount}/${items.length} thực thi trực tiếp</span>`;
  }
  if (cat.id === "glow_studio") {
    return `<span class="pill pill-info">${dedicatedCount}/${items.length} · HOST Studio riêng</span>`;
  }
  if (dedicatedCount > 0) {
    return `<span class="pill pill-muted">${dedicatedCount} HOST riêng · ${items.length - dedicatedCount} chưa đấu nối</span>`;
  }
  return `<span class="pill pill-muted">0/${items.length} chưa đấu nối</span>`;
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
        return `
        <article class="card">
          <div class="tool-card-top">
            <h3>${escapeHtml(cat.name)}</h3>
            ${categorySummaryBadge(cat, items)}
          </div>
          <p class="muted" style="margin: 0.45rem 0 0.85rem;">${escapeHtml(cat.description)}</p>
          <div class="badges">
            ${items
              .map(
                (p) =>
                  `<a class="pill ${p.executable ? "pill-ok" : isDedicatedExternalHost(p) ? "pill-info" : "pill-muted"}" href="${escapeHtml(p.ui_route)}">${escapeHtml(p.name)}</a>`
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
            .map((prod) => {
              const dedicated = isDedicatedExternalHost(prod);
              const footLabel = prod.executable
                ? "Adapter đã kích hoạt tại Glowrivia"
                : dedicated
                ? "Giới thiệu · Không đăng ký adapter tại Glowrivia"
                : "Chỉ đọc trạng thái";
              const ctaLabel = prod.executable
                ? "Mở công cụ →"
                : dedicated
                ? "Xem vị trí hệ sinh thái →"
                : "Xem trạng thái →";
              return `
            <article class="tool-card ${prod.executable ? "tool-card-active" : ""}">
              <div>
                <div class="tool-card-top">
                  <h3>${escapeHtml(prod.name)}</h3>
                  ${statusPill(prod)}
                </div>
                <p>${escapeHtml(prod.summary)}</p>
              </div>
              <div class="tool-card-foot">
                <span class="muted">${footLabel}</span>
                <a class="btn ${prod.executable ? "btn-primary" : "btn-ghost"} btn-sm" href="${escapeHtml(prod.ui_route)}">
                  ${ctaLabel}
                </a>
              </div>
            </article>`;
            })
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
  const dedicated = isDedicatedExternalHost(product);
  const confirmedExternalLink =
    dedicated && product.domain_confirmed === true && typeof product.external_url === "string" && product.external_url
      ? `<a class="btn btn-primary btn-sm" href="${escapeHtml(product.external_url)}" target="_blank" rel="noopener noreferrer">Mở HOST chuyên biệt →</a>`
      : "";

  const boundaryNotice = dedicated
    ? product.hosting_plane === "SEPARATE_STUDIO_HOST"
      ? `Sản phẩm này thuộc hệ sinh thái <strong>GLOW Studio</strong> (chạy trên <strong>Studio HOST riêng</strong>; Video gọi qua hợp đồng nội bộ). Glowrivia.io chỉ hiển thị đúng vị trí hệ sinh thái, <strong>không đăng ký adapter trực tiếp và không có nút thực thi tại đây</strong> (API trả <code>501 DEDICATED_HOST_NO_DIRECT_ADAPTER</code>). ${
          confirmedExternalLink
            ? "Domain đã được Founder xác nhận."
            : "Domain Studio chưa được Founder xác nhận nên chưa gắn liên kết ngoài."
        }`
      : `Sản phẩm này vận hành trên <strong>HOST chuyên biệt <code>GLOW-VIDEO-HOST</code></strong> với đường thực thi, quyền, trạng thái và vòng đời riêng. Glowrivia.io chỉ giới thiệu vị trí hệ sinh thái, <strong>không chuyển adapter Video và không có nút thực thi tại đây</strong> (API trả <code>501 DEDICATED_HOST_NO_DIRECT_ADAPTER</code>). ${
          confirmedExternalLink
            ? "Domain đã được Founder xác nhận."
            : "Domain Video HOST chưa được Founder xác nhận nên chưa gắn liên kết ngoài."
        }`
    : `Công cụ này hiện <strong>chưa đấu nối</strong> vào Glowrivia.io nên nút thực thi bị khóa (API trả <code>501 PRODUCT_NOT_CONNECTED</code>). Host không tự cấp quyền và không công khai thông tin upstream nội bộ.`;

  const actionsHtml = dedicated
    ? `
    <div class="actions">
      ${confirmedExternalLink}
      <a class="btn btn-ghost btn-sm" href="#/catalog">Quay lại Danh mục hệ sinh thái</a>
      <a class="btn btn-ghost btn-sm" href="#/tools/glow-code">Chuyển sang Glow Code</a>
      <a class="btn btn-ghost btn-sm" href="#/tools/ai-assurance">Chuyển sang AI Assurance</a>
    </div>`
    : `
    <div class="actions">
      <button class="btn btn-disabled" type="button" disabled>Chưa đấu nối — chưa cho thực thi</button>
      <a class="btn btn-ghost btn-sm" href="#/tools/glow-code">Chuyển sang Glow Code</a>
      <a class="btn btn-ghost btn-sm" href="#/tools/ai-assurance">Chuyển sang AI Assurance</a>
    </div>`;

  el.innerHTML = `
    <div class="panel-head">
      <div>
        <div class="eyebrow-row">
          ${statusPill(product)}
          <span class="pill pill-muted">${escapeHtml(product.hosting_label || product.category)}</span>
        </div>
        <h1>${escapeHtml(product.name)}</h1>
        <p class="muted">${escapeHtml(product.summary)}</p>
      </div>
      <a class="btn btn-ghost btn-sm" href="#/catalog">← Quay lại Danh mục</a>
    </div>
    <div class="ceiling-banner">
      <strong>Trần tuyên bố (Claim Ceiling):</strong> <code>${escapeHtml(product.claim_ceiling)}</code><br/>
      ${boundaryNotice}
    </div>
    ${actionsHtml}
    ${gaps ? `<div class="gaps-box"><strong>Phạm vi &amp; Ranh giới đã công bố:</strong><ul>${gaps}</ul></div>` : ""}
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
