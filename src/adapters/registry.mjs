/**
 * Single-Source Product Catalog & Adapter Registry for Glowrivia Host.
 *
 * Security & Plane Separation Invariants:
 * - Reads product definitions exclusively from `contracts/glowrivia_product_catalog_v1.json`.
 * - Separates shared gateway/UI concerns from per-product adapters.
 * - Never exposes internal upstream URLs, ports, hostnames, or filesystem paths.
 * - Never grants permissions or substitutes for Private Core RBAC/entitlements.
 * - Fails closed for internal-only products (`403 INTERNAL_ONLY_PRODUCT`) and
 *   unconnected products (`501 PRODUCT_NOT_CONNECTED`).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { glowCodeAdapter } from "./glow_code_adapter.mjs";
import { aiAssuranceAdapter } from "./ai_assurance_adapter.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CATALOG_PATH = path.resolve(__dirname, "..", "..", "contracts", "glowrivia_product_catalog_v1.json");

const ACTIVE_ADAPTERS = new Map([
  [glowCodeAdapter.productId, glowCodeAdapter],
  [aiAssuranceAdapter.productId, aiAssuranceAdapter],
]);

// Explicitly allowlisted public fields to guarantee zero internal upstream metadata leakage
function sanitizePublicProduct(raw) {
  const adapter = ACTIVE_ADAPTERS.get(raw.product_id) || null;
  const isExecutable = Boolean(raw.executable === true && adapter && adapter.executable === true);
  return {
    product_id: String(raw.product_id),
    slug: String(raw.slug),
    name: String(raw.name),
    category: String(raw.category),
    visibility: String(raw.visibility || "PUBLIC"),
    execution_status: isExecutable ? "ACTIVE_ENFORCED" : "NOT_CONNECTED",
    executable: isExecutable,
    ui_route: String(raw.ui_route || `#/tools/${raw.slug}`),
    api_entrypoints: isExecutable ? [...(raw.api_entrypoints || [])] : [],
    required_entitlement: isExecutable ? raw.required_entitlement || null : null,
    summary: String(raw.summary || ""),
    supported_domains: Array.isArray(raw.supported_domains) ? raw.supported_domains.map((d) => ({ id: String(d.id), label: String(d.label) })) : [],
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
      host_identity: String(rawCatalog.platform?.host_identity || "glowrivia-host"),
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
    if (!prod.executable) {
      return {
        status: 501,
        body: {
          error_code: "PRODUCT_NOT_CONNECTED",
          product_id: prod.product_id,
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
