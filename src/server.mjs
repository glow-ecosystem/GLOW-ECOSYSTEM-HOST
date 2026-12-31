/**
 * GLOW-META-ASSURANCE-HOST — Public Zero-Dependency HTTP/HTTPS Server & MCP Gateway.
 * Node.js 24 stdlib only (node:http, node:https, node:fs, node:path, node:url).
 *
 * Security invariants:
 * - Zero Private Factory Core code or secrets embedded.
 * - Identity & tenant_id come exclusively from verified Private Core tokens.
 * - Cookie sessions are AES-256-GCM encrypted, HttpOnly, SameSite=Strict + CSRF header required on mutations.
 * - All egress responses are K04-redacted before returning to callers.
 */
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.mjs";
import { CoreProxyClient } from "./core_proxy.mjs";
import {
  parseCookies,
  randomTokenHex,
  sealSessionCookie,
  timingSafeEqualStr,
  unsealSessionCookie,
} from "./crypto.mjs";
import { redactValue } from "./redaction.mjs";
import { loadProductRegistry } from "./adapters/registry.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, "..", "public");
const ALLOWED_STATIC_ASSETS = new Set([
  "index.html",
  "app.css",
  "app.js",
  "modules/catalog_view.js",
  "modules/glow_code_view.js",
  "modules/ai_assurance_view.js",
]);
const SPA_HTML_ROUTE_RE = /^\/(?:catalog|console|tools\/[a-z0-9-]+)?\/?$/;
const PLAN_CATALOG_PATH = path.resolve(__dirname, "..", "PLAN_CATALOG.json");
const API_CONTRACT_PATH = path.resolve(__dirname, "..", "contracts", "glow_host_api_v1.json");
const SESSION_COOKIE_NAME = "glow_host_sess";
const CSRF_COOKIE_NAME = "glow_host_csrf";
const MAX_BODY_BYTES = 2 * 1024 * 1024;

const STATIC_MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'",
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("BODY_TOO_LARGE"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function sendJson(res, status, obj, extraHeaders = {}) {
  const payload = Buffer.from(JSON.stringify(redactValue(obj)), "utf8");
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": String(payload.length),
    ...extraHeaders,
  });
  res.end(payload);
}

function sendText(res, status, text, contentType, extraHeaders = {}) {
  const payload = Buffer.from(text, "utf8");
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    "Content-Type": contentType,
    "Cache-Control": "no-store",
    "Content-Length": String(payload.length),
    ...extraHeaders,
  });
  res.end(payload);
}

function buildSessionCookies(sessionObj, csrfToken, secure) {
  const secFlag = secure ? "; Secure" : "";
  return [
    `${SESSION_COOKIE_NAME}=${sessionObj}; Path=/; HttpOnly; SameSite=Strict${secFlag}; Max-Age=3600`,
    `${CSRF_COOKIE_NAME}=${csrfToken}; Path=/; SameSite=Strict${secFlag}; Max-Age=3600`,
  ];
}

function clearSessionCookies(secure) {
  const secFlag = secure ? "; Secure" : "";
  return [
    `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict${secFlag}; Max-Age=0`,
    `${CSRF_COOKIE_NAME}=; Path=/; SameSite=Strict${secFlag}; Max-Age=0`,
  ];
}

function extractAuth(req, config) {
  const authHeader = String(req.headers.authorization || "");
  if (authHeader.startsWith("Bearer ") && authHeader.length > 10) {
    return { mode: "bearer", accessToken: authHeader.slice(7).trim(), refreshToken: null, csrf: null };
  }
  const cookies = parseCookies(req.headers.cookie || "");
  const sealed = cookies[SESSION_COOKIE_NAME];
  if (!sealed) return { mode: "none", accessToken: null, refreshToken: null, csrf: null };
  const sess = unsealSessionCookie(sealed, config.sessionSecret);
  if (!sess || !sess.access_token) return { mode: "none", accessToken: null, refreshToken: null, csrf: null };
  return {
    mode: "cookie",
    accessToken: sess.access_token,
    refreshToken: sess.refresh_token || null,
    csrf: sess.csrf || null,
  };
}

function validateCsrfIfCookie(req, auth) {
  if (auth.mode !== "cookie") return true;
  const headerCsrf = String(req.headers["x-csrf-token"] || "");
  return Boolean(auth.csrf && headerCsrf && timingSafeEqualStr(auth.csrf, headerCsrf));
}

function stripClientTenantFields(bodyBuf) {
  if (!bodyBuf || bodyBuf.length === 0) return bodyBuf;
  try {
    const obj = JSON.parse(bodyBuf.toString("utf8"));
    if (obj && typeof obj === "object" && !Array.isArray(obj)) {
      // Defense-in-depth: remove any client-supplied tenant_id / account_id / role
      delete obj.tenant_id;
      delete obj.account_id;
      delete obj.role;
      delete obj.entitlements;
      return Buffer.from(JSON.stringify(obj), "utf8");
    }
  } catch {
    // Let private core reject malformed JSON
  }
  return bodyBuf;
}

const ALLOWED_ADMISSION_KEYS = new Set(["admission_doc", "dry_run"]);

function validateHostBoundaryGuard(pathname, method, bodyBuf, productRegistry) {
  if (method !== "POST" || !bodyBuf || bodyBuf.length === 0) return null;
  let obj;
  try {
    obj = JSON.parse(bodyBuf.toString("utf8"));
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;

  if (/^\/api\/v1\/jobs\/[^/]+\/admission$/.test(pathname)) {
    const forbidden = Object.keys(obj).filter((k) => !ALLOWED_ADMISSION_KEYS.has(k));
    if (forbidden.length > 0) {
      return {
        status: 400,
        body: {
          error: "CALLER_TRUST_OVERRIDE_FORBIDDEN",
          error_code: "CALLER_TRUST_OVERRIDE_FORBIDDEN",
          message: `only admission_doc and optional dry_run may be submitted; forbidden fields: ${forbidden.sort().join(", ")}`,
        },
      };
    }
  }

  return productRegistry.validateAdapterGuards(pathname, method, obj);
}

export function createHostServer(config) {
  const proxy = new CoreProxyClient(config);
  const productRegistry = loadProductRegistry();
  const staticPlanCatalog = JSON.parse(fs.readFileSync(PLAN_CATALOG_PATH, "utf8"));
  const staticApiContract = JSON.parse(fs.readFileSync(API_CONTRACT_PATH, "utf8"));
  const healthRpm = Number(config.healthRateLimitPerMin || 30);
  const authRpm = Number(config.authRateLimitPerMin || 20);
  const jobRpm = Number(config.jobRateLimitPerMin || 30);
  const healthBuckets = new Map();
  const authBuckets = new Map();
  const jobBuckets = new Map();
  const MAX_RATE_BUCKETS = 4096;

  function normalizePeerIp(addr) {
    const raw = String(addr || "unknown").trim();
    if (raw.startsWith("::ffff:")) return raw.slice(7);
    return raw;
  }

  function resolveVerifiedClientIp(req) {
    const peerIp = normalizePeerIp(req.socket?.remoteAddress);
    const trustedSet = config.trustedProxies;
    const ingressSecret = String(config.ingressProxySecret || "");
    if (!trustedSet || trustedSet.size === 0 || !ingressSecret) {
      return peerIp;
    }
    if (!trustedSet.has(peerIp)) {
      return peerIp;
    }
    const providedAuth = String(req.headers["x-glow-ingress-auth"] || "");
    if (!providedAuth || !timingSafeEqualStr(providedAuth, ingressSecret)) {
      return peerIp;
    }
    const hdrName = config.trustedClientIpHeader || "cf-connecting-ip";
    const forwarded = String(req.headers[hdrName] || "").split(",")[0].trim();
    if (!forwarded || forwarded.length > 64 || !/^[A-Za-z0-9:._-]+$/.test(forwarded)) {
      return peerIp;
    }
    return normalizePeerIp(forwarded);
  }

  function checkBucketRateLimit(buckets, key, limitRpm) {
    const now = Date.now();
    const winMs = 60_000;
    if (buckets.size >= MAX_RATE_BUCKETS && !buckets.has(key)) {
      for (const [k, arr] of buckets.entries()) {
        if (!arr.length || now - arr[arr.length - 1] >= winMs) buckets.delete(k);
      }
      if (buckets.size >= MAX_RATE_BUCKETS) {
        const oldestKey = buckets.keys().next().value;
        if (oldestKey !== undefined) buckets.delete(oldestKey);
      }
    }
    const prev = buckets.get(key) || [];
    const fresh = prev.filter((ts) => now - ts < winMs);
    if (fresh.length >= limitRpm) {
      buckets.set(key, fresh);
      const retryAfterSec = Math.max(1, Math.ceil((winMs - (now - fresh[0])) / 1000));
      return { allowed: false, retryAfterSec };
    }
    fresh.push(now);
    buckets.set(key, fresh);
    return { allowed: true, retryAfterSec: 0 };
  }

  function checkHealthRateLimit(req) {
    return checkBucketRateLimit(healthBuckets, resolveVerifiedClientIp(req), healthRpm);
  }

  function checkAuthRateLimit(req) {
    return checkBucketRateLimit(authBuckets, resolveVerifiedClientIp(req), authRpm);
  }

  function checkJobRateLimit(req) {
    return checkBucketRateLimit(jobBuckets, resolveVerifiedClientIp(req), jobRpm);
  }

  async function handleRequest(req, res) {
    const method = String(req.method || "GET").toUpperCase();
    const urlObj = new URL(req.url || "/", "http://localhost");
    const pathname = urlObj.pathname;

    try {
      // 1. Static Web UI assets (strict allowlist + SPA routes)
      if (method === "GET") {
        const stripped = pathname.startsWith("/") ? pathname.slice(1) : pathname;
        const rel =
          pathname === "/" || SPA_HTML_ROUTE_RE.test(pathname)
            ? "index.html"
            : ALLOWED_STATIC_ASSETS.has(stripped)
            ? stripped
            : null;
        if (rel !== null) {
          const full = path.resolve(PUBLIC_DIR, rel);
          if (!full.startsWith(PUBLIC_DIR + path.sep) && full !== path.join(PUBLIC_DIR, "index.html")) {
            return sendJson(res, 404, { error_code: "NOT_FOUND", message: "asset not found" });
          }
          if (!fs.existsSync(full)) {
            return sendJson(res, 404, { error_code: "NOT_FOUND", message: "asset not found" });
          }
          const ext = path.extname(full);
          const body = fs.readFileSync(full);
          res.writeHead(200, {
            ...SECURITY_HEADERS,
            "Content-Type": STATIC_MIME[ext] || "application/octet-stream",
            "Cache-Control": "no-cache",
            "Content-Length": String(body.length),
          });
          res.end(body);
          return;
        }
      }

      if (method === "GET" && pathname === "/api/v1/contract") {
        return sendJson(res, 200, staticApiContract);
      }

      if (method === "GET" && pathname === "/api/v1/catalog") {
        return sendJson(res, 200, productRegistry.publicCatalogPayload);
      }

      const prodExecMatch = method === "POST" ? pathname.match(/^\/api\/v1\/products\/([A-Za-z0-9_-]{1,64})\/execute$/) : null;
      if (prodExecMatch) {
        const guard = productRegistry.resolveExecuteGuard(prodExecMatch[1]);
        return sendJson(res, guard.status, guard.body);
      }

      // 2. Public health summary (rate-limited, TTL-backed Core readiness, zero internal leakage)
      if (method === "GET" && pathname === "/api/v1/health") {
        const rl = checkHealthRateLimit(req);
        if (!rl.allowed) {
          return sendJson(
            res,
            429,
            {
              status: "rate_limited",
              error_code: "HEALTH_RATE_LIMITED",
              message: "public health rate limit exceeded",
              retry_after_sec: rl.retryAfterSec,
            },
            { "Retry-After": String(rl.retryAfterSec) }
          );
        }
        const core = await proxy.forward({ method: "GET", pathWithQuery: "/api/v1/health" });
        const coreResponded = Boolean(core.json && core.json.service === "gmaf-private-core");
        const sandboxReady = Boolean(core.ok && core.json && core.json.sandbox_ready === true);
        const maintBlocked = Boolean(core.json && core.json.maintenance_blocked === true);
        if (!core.ok || !sandboxReady || maintBlocked) {
          return sendJson(res, 503, {
            status: coreResponded ? "HOLD" : "degraded",
            canonical_repository: "glow-ecosystem/GLOW-ECOSYSTEM-HOST",
            platform_host: "glowrivia-host",
            host_service: "glow-meta-assurance-host",
            core_reachable: coreResponded,
            sandbox_ready: Boolean(coreResponded && core.json.sandbox_ready === true),
            maintenance_blocked: maintBlocked,
            billing_enabled: false,
            error_code: !coreResponded
              ? "CORE_UNAVAILABLE"
              : maintBlocked
              ? "MAINTENANCE_OR_RECOVERY_HOLD"
              : "SANDBOX_UNAVAILABLE",
          });
        }
        return sendJson(res, 200, {
          status: "ok",
          canonical_repository: "glow-ecosystem/GLOW-ECOSYSTEM-HOST",
          platform_host: "glowrivia-host",
          host_service: "glow-meta-assurance-host",
          api_version: "v1",
          core_reachable: true,
          sandbox_ready: true,
          billing_enabled: false,
          products: core.json.products || ["glow_code", "ai_assurance"],
        });
      }

      // 3. Public plan catalog (live Core plans if reachable, else static safe catalog)
      if (method === "GET" && pathname === "/api/v1/plans") {
        const core = await proxy.forward({ method: "GET", pathWithQuery: "/api/v1/plans" });
        if (core.ok && core.json) {
          return sendJson(res, 200, { ...core.json, billing_enabled: false });
        }
        return sendJson(res, 200, staticPlanCatalog);
      }

      // 4. Unified GLOW Auth: Login / Refresh / Logout (rate-limited by verified ingress IP)
      if (method === "POST" && pathname === "/api/v1/auth/login") {
        const rl = checkAuthRateLimit(req);
        if (!rl.allowed) {
          return sendJson(
            res,
            429,
            {
              error_code: "AUTH_RATE_LIMITED",
              message: "authentication rate limit exceeded",
              retry_after_sec: rl.retryAfterSec,
            },
            { "Retry-After": String(rl.retryAfterSec) }
          );
        }
        const raw = await readBody(req);
        const core = await proxy.forward({
          method: "POST",
          pathWithQuery: "/api/v1/auth/login",
          bodyBuffer: raw,
        });
        if (!core.ok || !core.json) {
          return sendJson(res, core.status, core.json || { error_code: "AUTH_FAILED" });
        }
        const csrfToken = randomTokenHex(24);
        const sealed = sealSessionCookie(
          {
            access_token: core.json.access_token,
            refresh_token: core.json.refresh_token,
            csrf: csrfToken,
          },
          config.sessionSecret
        );
        const cookies = buildSessionCookies(sealed, csrfToken, config.cookieSecure);
        // API/CLI callers may inspect access_token if header X-GLOW-Client-Mode=api;
        // Browser sessions use HttpOnly cookie + csrf_token.
        const clientMode = String(req.headers["x-glow-client-mode"] || "browser").toLowerCase();
        const respBody =
          clientMode === "api"
            ? { ...core.json, csrf_token: csrfToken }
            : {
                authenticated: true,
                csrf_token: csrfToken,
                expires_in_seconds: core.json.expires_in_seconds,
                principal: core.json.principal,
              };
        return sendJson(res, 200, respBody, { "Set-Cookie": cookies });
      }

      if (method === "POST" && pathname === "/api/v1/auth/refresh") {
        const rl = checkAuthRateLimit(req);
        if (!rl.allowed) {
          return sendJson(
            res,
            429,
            {
              error_code: "AUTH_RATE_LIMITED",
              message: "authentication rate limit exceeded",
              retry_after_sec: rl.retryAfterSec,
            },
            { "Retry-After": String(rl.retryAfterSec) }
          );
        }
        const auth = extractAuth(req, config);
        if (auth.mode === "cookie" && !validateCsrfIfCookie(req, auth)) {
          return sendJson(res, 403, { error_code: "CSRF_INVALID", message: "missing or invalid X-CSRF-Token" });
        }
        const raw = await readBody(req);
        let refreshToken = auth.refreshToken;
        if (!refreshToken && raw.length > 0) {
          try {
            refreshToken = JSON.parse(raw.toString("utf8")).refresh_token || null;
          } catch {
            refreshToken = null;
          }
        }
        if (!refreshToken) {
          return sendJson(res, 401, { error_code: "REFRESH_REQUIRED", message: "refresh token required" });
        }
        const core = await proxy.forward({
          method: "POST",
          pathWithQuery: "/api/v1/auth/refresh",
          bodyBuffer: Buffer.from(JSON.stringify({ refresh_token: refreshToken }), "utf8"),
        });
        if (!core.ok || !core.json) {
          return sendJson(res, core.status, core.json || { error_code: "REFRESH_FAILED" }, {
            "Set-Cookie": clearSessionCookies(config.cookieSecure),
          });
        }
        const csrfToken = randomTokenHex(24);
        const sealed = sealSessionCookie(
          {
            access_token: core.json.access_token,
            refresh_token: core.json.refresh_token,
            csrf: csrfToken,
          },
          config.sessionSecret
        );
        const cookies = buildSessionCookies(sealed, csrfToken, config.cookieSecure);
        const clientMode = String(req.headers["x-glow-client-mode"] || "browser").toLowerCase();
        const respBody =
          clientMode === "api"
            ? { ...core.json, csrf_token: csrfToken }
            : { authenticated: true, csrf_token: csrfToken, principal: core.json.principal };
        return sendJson(res, 200, respBody, { "Set-Cookie": cookies });
      }

      if (method === "POST" && pathname === "/api/v1/auth/logout") {
        const auth = extractAuth(req, config);
        if (auth.mode === "cookie" && !validateCsrfIfCookie(req, auth)) {
          return sendJson(res, 403, { error_code: "CSRF_INVALID", message: "missing or invalid X-CSRF-Token" });
        }
        if (auth.accessToken) {
          await proxy.forward({
            method: "POST",
            pathWithQuery: "/api/v1/auth/logout",
            bearerToken: auth.accessToken,
            bodyBuffer: Buffer.from("{}", "utf8"),
          });
        }
        return sendJson(
          res,
          200,
          { ok: true, logged_out: true },
          { "Set-Cookie": clearSessionCookies(config.cookieSecure) }
        );
      }

      // 5. All remaining /api/v1/* and /mcp/v1 routes require verified authentication
      const isApi = pathname.startsWith("/api/v1/");
      const isMcp = pathname === "/mcp/v1";
      if (!isApi && !isMcp) {
        return sendJson(res, 404, { error_code: "NOT_FOUND", message: "route not found" });
      }

      const auth = extractAuth(req, config);
      if (!auth.accessToken) {
        return sendJson(res, 401, { error_code: "AUTH_REQUIRED", message: "authentication required" });
      }
      if (method !== "GET" && method !== "HEAD" && !validateCsrfIfCookie(req, auth)) {
        return sendJson(res, 403, { error_code: "CSRF_INVALID", message: "missing or invalid X-CSRF-Token" });
      }

      // Allowlist exact forwarding paths (shared gateway + active product adapters)
      const allowedExact = new Set([
        "/api/v1/me",
        "/api/v1/usage",
        "/api/v1/jobs",
        "/api/v1/mcp",
        "/mcp/v1",
        ...productRegistry.allowedProductExactRoutes,
      ]);
      const allowedJobRe =
        /^\/api\/v1\/jobs\/[A-Za-z0-9][A-Za-z0-9_-]{1,63}(?:\/(?:recheck|cancel|reviewer-receipt|report|admission))?$/;

      if (!allowedExact.has(pathname) && !allowedJobRe.test(pathname)) {
        return sendJson(res, 404, { error_code: "ROUTE_NOT_ALLOWED", message: "endpoint not exposed by public host" });
      }

      const isJobSubmitSurface =
        method === "POST" &&
        (productRegistry.productJobSubmitRoutes.has(pathname) ||
          pathname === "/mcp/v1" ||
          pathname === "/api/v1/mcp" ||
          /^\/api\/v1\/jobs\/[^/]+\/recheck$/.test(pathname));
      if (isJobSubmitSurface) {
        const rlJob = checkJobRateLimit(req);
        if (!rlJob.allowed) {
          return sendJson(
            res,
            429,
            {
              error_code: "JOB_RATE_LIMITED",
              message: "job submission rate limit exceeded",
              retry_after_sec: rlJob.retryAfterSec,
            },
            { "Retry-After": String(rlJob.retryAfterSec) }
          );
        }
      }

      let bodyBuf = method === "GET" || method === "HEAD" ? Buffer.alloc(0) : await readBody(req);
      if (method === "POST" && isApi) {
        const guardErr = validateHostBoundaryGuard(pathname, method, bodyBuf, productRegistry);
        if (guardErr) {
          return sendJson(res, guardErr.status, guardErr.body);
        }
        // Do not strip fields inside signed K02 or admission envelopes
        if (!/^\/api\/v1\/jobs\/[^/]+\/(?:admission|reviewer-receipt)$/.test(pathname)) {
          bodyBuf = stripClientTenantFields(bodyBuf);
        }
      }

      const targetPath = pathname === "/mcp/v1" ? "/api/v1/mcp" : pathname;
      const idem = req.headers["idempotency-key"] ? String(req.headers["idempotency-key"]) : null;
      const core = await proxy.forward({
        method,
        pathWithQuery: targetPath + urlObj.search,
        bodyBuffer: bodyBuf,
        bearerToken: auth.accessToken,
        idempotencyKey: idem,
      });

      if (core.json !== null) {
        return sendJson(res, core.status, core.json);
      }
      return sendText(res, core.status, core.text || "", core.contentType);
    } catch (err) {
      const code = err && err.statusCode ? err.statusCode : 500;
      return sendJson(res, code, {
        error_code: code === 413 ? "BODY_TOO_LARGE" : "HOST_INTERNAL_ERROR",
        message: code === 413 ? "request body exceeds maximum allowed size" : "internal gateway error",
      });
    }
  }

  const server = config.tlsOptions
    ? https.createServer(config.tlsOptions, handleRequest)
    : http.createServer(handleRequest);
  return server;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const cfg = loadConfig(process.env);
  const srv = createHostServer(cfg);
  srv.listen(cfg.port, cfg.host, () => {
    const proto = cfg.tlsOptions ? "https" : "http";
    const addr = srv.address();
    console.log(
      JSON.stringify({
        event: "glow_host_started",
        url: `${proto}://${cfg.host}:${addr.port}`,
        billing_enabled: cfg.billingEnabled,
      })
    );
  });
}
