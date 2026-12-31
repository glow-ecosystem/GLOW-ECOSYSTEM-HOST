/**
 * Single-Source Product Catalog & Adapter Registry for Glowrivia.io (GLOW-ECOSYSTEM-HOST).
 *
 * Security & Plane Separation Invariants:
 * - Reads product definitions exclusively from `contracts/glowrivia_product_catalog_v1.json`.
 * - Separates shared gateway/UI concerns from per-product adapters.
 * - Direct execution adapters are strictly limited to Core-backed Glowrivia tools (`glow_code`, `ai_assurance`).
 * - Specialized dedicated-HOST products (`SEPARATE_VIDEO_HOST`, `SEPARATE_STUDIO_HOST`) are NEVER registered
 *   as direct execution adapters on Glowrivia and NEVER emit unconfirmed hardcoded external URLs.
 * - Never exposes internal upstream URLs, ports, hostnames, or filesystem paths.
 * - Never grants permissions or substitutes for Private Core RBAC/entitlements.
 * - Fails closed for internal-only products (`403 INTERNAL_ONLY_PRODUCT`),
 *   dedicated-HOST directory products (`501 DEDICATED_HOST_NO_DIRECT_ADAPTER`), and
 *   unconnected products (`501 PRODUCT_NOT_CONNECTED`).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { glowCodeAdapter } from "./glow_code_adapter.mjs";
import { aiAssuranceAdapter } from "./ai_assurance_adapter.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CATALOG_PATH = path.resolve(__dirname, "..", "..", "contracts", "glowrivia_product_catalog_v1.json");

const DEDICATED_EXTERNAL_PLANES = new Set(["SEPARATE_VIDEO_HOST", "SEPARATE_STUDIO_HOST"]);

const ACTIVE_ADAPTERS = new Map([
  [glowCodeAdapter.productId, glowCodeAdapter],
  [aiAssuranceAdapter.productId, aiAssuranceAdapter],
]);

function sanitizeExternalUrl(rawUrl, domainConfirmed) {
  if (domainConfirmed !== true || typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!/^https:\/\/[a-z0-9.-]+(?:\/[^\s]*)?$/i.test(trimmed)) return null;
  return trimmed;
}

// Explicitly allowlisted public fields to guarantee zero internal upstream metadata leakage
function sanitizePublicProduct(raw) {
  const hostingPlane = String(raw.hosting_plane || "GLOWRIVIA_ECOSYSTEM_HOST");
  const isDedicatedExternalHost = DEDICATED_EXTERNAL_PLANES.has(hostingPlane);
  const adapter = isDedicatedExternalHost ? null : ACTIVE_ADAPTERS.get(raw.product_id) || null;
  const isExecutable = Boolean(!isDedicatedExternalHost && raw.executable === true && adapter && adapter.executable === true);
  const domainConfirmed = raw.domain_confirmed === true;
  const executionStatus = isExecutable
    ? "ACTIVE_ENFORCED"
    : isDedicatedExternalHost
    ? "DEDICATED_HOST_DIRECTORY_ONLY"
    : "NOT_CONNECTED";

  return {
    product_id: String(raw.product_id),
    slug: String(raw.slug),
    name: String(raw.name),
    category: String(raw.category),
    visibility: String(raw.visibility || "PUBLIC"),
    hosting_plane: hostingPlane,
    hosting_label: String(raw.hosting_label || (isExecutable ? "Thực thi trực tiếp tại Glowrivia.io" : "Chưa đấu nối")),
    studio_group: raw.studio_group ? String(raw.studio_group) : null,
    external_host_repo: raw.external_host_repo ? String(raw.external_host_repo) : null,
    domain_confirmed: domainConfirmed,
    external_url: isDedicatedExternalHost ? sanitizeExternalUrl(raw.external_url, domainConfirmed) : null,
    execution_status: executionStatus,
    executable: isExecutable,
    ui_route: String(raw.ui_route || `#/tools/${raw.slug}`),
    api_entrypoints: isExecutable ? [...(raw.api_entrypoints || [])] : [],
    required_entitlement: isExecutable ? raw.required_entitlement || null : null,
    summary: String(raw.summary || ""),
    supported_domains: Array.isArray(raw.supported_domains)
      ? raw.supported_domains.map((d) => ({ id: String(d.id), label: String(d.label) }))
      : [],
    supported_criteria_packs: Array.isArray(raw.supported_criteria_packs) ? raw.supported_criteria_packs.map(String) : [],
    declared_gaps: Array.isArray(raw.declared_gaps) ? raw.declared_gaps.map(String) : [],
    claim_ceiling: String(raw.claim_ceiling || "CATALOG_STATUS_ONLY_NOT_CONNECTED"),
  };
}

export function loadProductRegistry() {
  const rawCatalog = JSON.parse(fs.readFileSync(CATALOG_PATH, "utf8"));
  const publicProducts = (rawCatalog.products || [])
    .filter((p) => String(p.visibility || "").toUpperCase() === "PUBLIC")
    .map(sanitizePublicProduct);

  const internalProducts = ((rawCatalog.internal_only_policy && rawCatalog.internal_only_policy.products) || []).map((p) => ({
    product_id: String(p.product_id),
    name: String(p.name),
    visibility: "INTERNAL_ONLY",
    executable: false,
    notice: String(p.notice || "Internal only."),
  }));

  const byIdOrSlug = new Map();
  for (const p of publicProducts) {
    byIdOrSlug.set(p.product_id.toLowerCase(), p);
    byIdOrSlug.set(p.slug.toLowerCase(), p);
  }
  const internalIds = new Set(internalProducts.map((p) => p.product_id.toLowerCase()));

  const allowedProductExactRoutes = new Set();
  const productJobSubmitRoutes = new Set();
  for (const adapter of ACTIVE_ADAPTERS.values()) {
    for (const r of adapter.allowedExactRoutes) allowedProductExactRoutes.add(r);
    for (const r of adapter.jobSubmitRoutes) productJobSubmitRoutes.add(r);
  }

  const publicCatalogPayload = {
    schema_version: String(rawCatalog.schema_version || "glowrivia-product-catalog-v1"),
    platform: {
      brand: String(rawCatalog.platform?.brand || "Glowrivia.io"),
      canonical_repository: String(rawCatalog.platform?.canonical_repository || "glow-ecosystem/GLOW-ECOSYSTEM-HOST"),
      repository_id: Number(rawCatalog.platform?.repository_id || 1411525405),
      host_identity: String(rawCatalog.platform?.host_identity || "glowrivia-host"),
      compat_host_service: String(rawCatalog.platform?.compat_host_service || "glow-meta-assurance-host"),
      tagline: String(rawCatalog.platform?.tagline || ""),
      billing_enabled: false,
      release_stage: String(rawCatalog.platform?.release_stage || "INVITE_PILOT_CANDIDATE"),
      manifesto_pillars: (rawCatalog.platform?.manifesto_pillars || []).map((m) => ({
        id: String(m.id),
        title: String(m.title),
        summary: String(m.summary),
      })),
    },
    categories: (rawCatalog.categories || []).map((c) => ({
      id: String(c.id),
      name: String(c.name),
      description: String(c.description),
    })),
    products: publicProducts,
    internal_only_policy: {
      products: internalProducts,
    },
  };

  function validateAdapterGuards(pathname, method, parsedBody) {
    for (const adapter of ACTIVE_ADAPTERS.values()) {
      const err = adapter.validateBoundary(pathname, method, parsedBody);
      if (err) return err;
    }
    return null;
  }

  function resolveExecuteGuard(rawId) {
    const key = String(rawId || "").trim().toLowerCase();
    if (!key) {
      return {
        status: 400,
        body: { error_code: "PRODUCT_ID_REQUIRED", message: "product identifier required" },
      };
    }
    if (internalIds.has(key)) {
      return {
        status: 403,
        body: {
          error_code: "INTERNAL_ONLY_PRODUCT",
          product_id: key,
          executable: false,
          message: "product is internal-only and cannot be executed through public Glowrivia Host",
        },
      };
    }
    const prod = byIdOrSlug.get(key);
    if (!prod) {
      return {
        status: 404,
        body: {
          error_code: "PRODUCT_NOT_FOUND",
          product_id: key,
          message: "unknown product identifier",
        },
      };
    }
    if (DEDICATED_EXTERNAL_PLANES.has(prod.hosting_plane)) {
      return {
        status: 501,
        body: {
          error_code: "DEDICATED_HOST_NO_DIRECT_ADAPTER",
          product_id: prod.product_id,
          hosting_plane: prod.hosting_plane,
          execution_status: prod.execution_status,
          executable: false,
          domain_confirmed: prod.domain_confirmed,
          external_url: prod.external_url,
          message: `${prod.name} runs on a dedicated HOST (${prod.hosting_plane}) and has no direct execution adapter on Glowrivia.io`,
        },
      };
    }
    if (!prod.executable) {
      return {
        status: 501,
        body: {
          error_code: "PRODUCT_NOT_CONNECTED",
          product_id: prod.product_id,
          hosting_plane: prod.hosting_plane,
          execution_status: prod.execution_status,
          executable: false,
          message: `${prod.name} is not connected to Glowrivia Host yet and cannot be executed`,
        },
      };
    }
    return {
      status: 400,
      body: {
        error_code: "USE_CANONICAL_PRODUCT_ENDPOINT",
        product_id: prod.product_id,
        canonical_entrypoints: prod.api_entrypoints,
        message: `use canonical authenticated Core-backed endpoint for ${prod.name}`,
      },
    };
  }

  return {
    publicCatalogPayload,
    allowedProductExactRoutes,
    productJobSubmitRoutes,
    validateAdapterGuards,
    resolveExecuteGuard,
  };
}
