/**
 * Dedicated Product Adapter — GLOW AI Assurance (`product_id = "ai_assurance"`).
 * Strictly thin public boundary adapter: enforces K02 self-labeling rejection before
 * forwarding to Private Core, which remains sole authority for identity, K02 registry,
 * criteria packs, and F001 admission verification.
 */
const FORBIDDEN_K02_SELF_LABELS = [
  "independence",
  "independence_class",
  "is_fixture",
  "key_custody",
  "reviewer_evidence_class",
];

export const aiAssuranceAdapter = {
  productId: "ai_assurance",
  slug: "ai-assurance",
  executable: true,
  allowedExactRoutes: new Set(["/api/v1/ai-assurance/engagements", "/api/v1/criteria-packs"]),
  jobSubmitRoutes: new Set(["/api/v1/ai-assurance/engagements"]),

  validateBoundary(pathname, method, obj) {
    if (method !== "POST" || !obj || typeof obj !== "object" || Array.isArray(obj)) {
      return null;
    }
    if (/^\/api\/v1\/jobs\/[^/]+\/reviewer-receipt$/.test(pathname)) {
      for (const field of FORBIDDEN_K02_SELF_LABELS) {
        if (field in obj || (obj.payload && typeof obj.payload === "object" && field in obj.payload)) {
          return {
            status: 403,
            body: {
              error: "K02_SELF_LABELED_INDEPENDENCE_FORBIDDEN",
              error_code: "K02_SELF_LABELED_INDEPENDENCE_FORBIDDEN",
              message: `caller cannot self-label '${field}'; Core derives it from trusted K02 registry`,
            },
          };
        }
      }
    }
    return null;
  },
};
