/**
 * Fail-closed runtime configuration loader for GLOW-META-ASSURANCE-HOST.
 * Zero external dependencies (Node.js 24 stdlib only).
 */
import fs from "node:fs";
import path from "node:path";

const MIN_SECRET_LEN = 32;

export function loadConfig(env = process.env) {
  const host = String(env.GLOW_HOST_BIND || "127.0.0.1").trim();
  const port = Number.parseInt(String(env.GLOW_HOST_PORT || "8792"), 10);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("INVALID_CONFIG: GLOW_HOST_PORT must be an integer 0..65535");
  }

  const coreUrlRaw = String(env.GMAF_CORE_URL || "http://127.0.0.1:8788").trim().replace(/\/+$/, "");
  let parsedCore;
  try {
    parsedCore = new URL(coreUrlRaw);
  } catch {
    throw new Error("INVALID_CONFIG: GMAF_CORE_URL must be a valid http(s) URL");
  }
  if (parsedCore.protocol !== "http:" && parsedCore.protocol !== "https:") {
    throw new Error("INVALID_CONFIG: GMAF_CORE_URL protocol must be http or https");
  }
  const isLoopbackCore =
    parsedCore.hostname === "127.0.0.1" ||
    parsedCore.hostname === "localhost" ||
    parsedCore.hostname === "::1";
  if (!isLoopbackCore && parsedCore.protocol !== "https:") {
    throw new Error("SECURITY_CONFIG_ERROR: non-loopback GMAF_CORE_URL requires https:// TLS");
  }

  const sessionSecret = String(env.GLOW_HOST_SESSION_SECRET || "");
  const coreServiceSecret = String(env.GLOW_CORE_SERVICE_SECRET || "");
  if (sessionSecret.length < MIN_SECRET_LEN || sessionSecret.includes("REPLACE_WITH")) {
    throw new Error("SECURITY_CONFIG_ERROR: GLOW_HOST_SESSION_SECRET must be at least 32 random chars");
  }
  if (coreServiceSecret.length < MIN_SECRET_LEN || coreServiceSecret.includes("REPLACE_WITH")) {
    throw new Error("SECURITY_CONFIG_ERROR: GLOW_CORE_SERVICE_SECRET must be at least 32 random chars");
  }

  const billingEnabled = String(env.GLOW_BILLING_ENABLED || "false").toLowerCase() === "true";
  if (billingEnabled) {
    throw new Error("COMMERCIAL_POLICY_HOLD: GLOW_BILLING_ENABLED=true is blocked until Founder release approval");
  }

  const timeoutMs = Math.max(
    1000,
    Math.min(120000, Number.parseInt(String(env.GLOW_HOST_TIMEOUT_MS || "20000"), 10) || 20000)
  );
  const healthRateLimitPerMin = Math.max(
    1,
    Math.min(600, Number.parseInt(String(env.GLOW_HOST_HEALTH_RPM || "30"), 10) || 30)
  );
  const authRateLimitPerMin = Math.max(
    1,
    Math.min(600, Number.parseInt(String(env.GLOW_HOST_AUTH_RPM || "20"), 10) || 20)
  );
  const jobRateLimitPerMin = Math.max(
    1,
    Math.min(600, Number.parseInt(String(env.GLOW_HOST_JOB_RPM || "30"), 10) || 30)
  );

  // Authenticated ingress proxy trust (FAIL-CLOSED DEFAULT-DENY: trusts ZERO client IP headers by default!)
  const trustedProxiesRaw = String(env.GLOW_HOST_TRUSTED_PROXIES || "").trim();
  const trustedProxies = new Set(
    trustedProxiesRaw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  );
  const ingressProxySecret = String(env.GLOW_HOST_INGRESS_PROXY_SECRET || "");
  if (ingressProxySecret && (ingressProxySecret.length < MIN_SECRET_LEN || ingressProxySecret.includes("REPLACE_WITH"))) {
    throw new Error("SECURITY_CONFIG_ERROR: GLOW_HOST_INGRESS_PROXY_SECRET must be at least 32 random chars when set");
  }
  const trustedClientIpHeader = String(env.GLOW_HOST_TRUSTED_CLIENT_IP_HEADER || "cf-connecting-ip")
    .trim()
    .toLowerCase();
  if (trustedClientIpHeader !== "cf-connecting-ip" && trustedClientIpHeader !== "x-real-ip") {
    throw new Error("INVALID_CONFIG: GLOW_HOST_TRUSTED_CLIENT_IP_HEADER must be cf-connecting-ip or x-real-ip");
  }

  const cookieSecure = String(env.GLOW_HOST_COOKIE_SECURE || "false").toLowerCase() === "true";

  const tlsCertPath = String(env.GLOW_HOST_TLS_CERT || "").trim();
  const tlsKeyPath = String(env.GLOW_HOST_TLS_KEY || "").trim();
  let tlsOptions = null;
  if (tlsCertPath || tlsKeyPath) {
    if (!tlsCertPath || !tlsKeyPath) {
      throw new Error("INVALID_CONFIG: both GLOW_HOST_TLS_CERT and GLOW_HOST_TLS_KEY are required for TLS");
    }
    tlsOptions = {
      cert: fs.readFileSync(path.resolve(tlsCertPath)),
      key: fs.readFileSync(path.resolve(tlsKeyPath)),
    };
  }

  return Object.freeze({
    host,
    port,
    coreUrl: coreUrlRaw,
    sessionSecret,
    coreServiceSecret,
    billingEnabled: false,
    timeoutMs,
    healthRateLimitPerMin,
    authRateLimitPerMin,
    jobRateLimitPerMin,
    trustedProxies,
    ingressProxySecret,
    trustedClientIpHeader,
    cookieSecure,
    tlsOptions,
  });
}
