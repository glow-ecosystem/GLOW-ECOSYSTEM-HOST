/**
 * Dedicated Product Adapter — Glow Code (`product_id = "glow_code"`).
 * Strictly thin public boundary adapter: forwards to Private Core via signed HMAC
 * without duplicating business logic, granting entitlements, or leaking internal upstreams.
 */
export const glowCodeAdapter = {
  productId: "glow_code",
  slug: "glow-code",
  executable: true,
  allowedExactRoutes: new Set(["/api/v1/glow-code/jobs"]),
  jobSubmitRoutes: new Set(["/api/v1/glow-code/jobs"]),

  validateBoundary(_pathname, _method, _parsedBody) {
    return null;
  },
};
