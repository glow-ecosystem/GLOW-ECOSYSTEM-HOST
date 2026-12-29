#!/usr/bin/env node
/**
 * Zero-dependency Post-Deploy / Post-Upgrade Live Health & Security Smoke Verifier.
 *
 * Usage:
 *   GLOW_SMOKE_URL=http://127.0.0.1:8790 node ops/smoke_verify.mjs
 */
import assert from "node:assert/strict";

const baseUrl = (process.env.GLOW_SMOKE_URL || "http://127.0.0.1:8792").replace(/\/+$/, "");

async function main() {
  const t0 = performance.now();

  // 1. UI & security headers
  const uiResp = await fetch(`${baseUrl}/`);
  assert.equal(uiResp.status, 200, `GET / expected 200, got ${uiResp.status}`);
  assert.equal(uiResp.headers.get("x-frame-options"), "DENY");
  assert.equal(uiResp.headers.get("x-content-type-options"), "nosniff");
  assert.match(uiResp.headers.get("content-security-policy") || "", /default-src 'self'/);
  const html = await uiResp.text();
  assert.match(html, /Glow Code/);
  assert.match(html, /AI Assurance/);

  // 2. Public health endpoint: Core reachable + sandbox ready + billing OFF + zero internal probe leak
  const healthResp = await fetch(`${baseUrl}/api/v1/health`);
  assert.equal(healthResp.status, 200, `GET /api/v1/health expected 200, got ${healthResp.status}`);
  const health = await healthResp.json();
  assert.equal(health.status, "ok");
  assert.equal(health.core_reachable, true, "Private Core must be reachable");
  assert.equal(health.sandbox_ready, true, "Live TTL-backed OS sandbox probe must report ready");
  assert.equal(health.billing_enabled, false, "billing_enabled must be false");
  assert.equal(health.os_sandbox_probe, undefined, "public health MUST NOT leak internal probe details");
  assert.equal(health.os_sandbox, undefined, "public health MUST NOT leak internal sandbox implementation string");

  // 3. Commercial plan catalog (billing OFF)
  const plansResp = await fetch(`${baseUrl}/api/v1/plans`);
  assert.equal(plansResp.status, 200, `GET /api/v1/plans expected 200, got ${plansResp.status}`);
  const plans = await plansResp.json();
  assert.equal(plans.billing_enabled, false);
  assert.ok(Array.isArray(plans.plans) && plans.plans.length >= 4);

  // 4. Unauthenticated /api/v1/me MUST fail-closed with 401
  const meResp = await fetch(`${baseUrl}/api/v1/me`);
  assert.equal(meResp.status, 401, "Unauthenticated /api/v1/me must return 401");

  const elapsedMs = Math.round(performance.now() - t0);
  console.log(
    JSON.stringify(
      {
        smoke_status: "PASS",
        target_url: baseUrl,
        core_reachable: health.core_reachable,
        sandbox_ready: health.sandbox_ready,
        billing_enabled: health.billing_enabled,
        plans_count: plans.plans.length,
        elapsed_ms: elapsedMs,
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error(JSON.stringify({ smoke_status: "FAIL", error: String(err?.message || err) }, null, 2));
  process.exit(1);
});
