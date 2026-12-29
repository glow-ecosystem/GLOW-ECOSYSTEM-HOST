/**
 * Minimal-privilege signed HTTP/HTTPS client to the Private GMAF Core API.
 * Enforces HMAC-SHA256 service authentication, request timeouts, degraded 503
 * translation, and K04 egress redaction.
 */
import { redactText, redactValue } from "./redaction.mjs";
import { signServiceRequest } from "./crypto.mjs";

export class CoreProxyClient {
  constructor(config) {
    this.config = config;
  }

  async forward({
    method,
    pathWithQuery,
    bodyBuffer = null,
    bearerToken = null,
    idempotencyKey = null,
    contentType = "application/json",
  }) {
    const upperMethod = String(method || "GET").toUpperCase();
    const url = new URL(pathWithQuery, this.config.coreUrl);
    const signPath = url.pathname + url.search; // Private Core signs full request path including query string
    const bodyBuf =
      bodyBuffer && bodyBuffer.length > 0 ? Buffer.from(bodyBuffer) : Buffer.alloc(0);
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = signServiceRequest({
      method: upperMethod,
      path: signPath,
      timestamp: ts,
      bodyBuffer: bodyBuf,
      serviceSecret: this.config.coreServiceSecret,
    });

    const headers = {
      "X-GLOW-Service-Timestamp": ts,
      "X-GLOW-Service-Signature": sig,
      Accept: "application/json, text/markdown, text/plain",
    };
    if (bodyBuf.length > 0) {
      headers["Content-Type"] = contentType;
    }
    if (bearerToken) {
      headers["Authorization"] = `Bearer ${bearerToken}`;
    }
    if (idempotencyKey) {
      headers["Idempotency-Key"] = String(idempotencyKey).slice(0, 128);
    }

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), this.config.timeoutMs);
    try {
      const resp = await fetch(url, {
        method: upperMethod,
        headers,
        body: upperMethod === "GET" || upperMethod === "HEAD" ? undefined : bodyBuf,
        signal: ac.signal,
      });
      const respCt = resp.headers.get("content-type") || "application/json; charset=utf-8";
      const rawText = await resp.text();
      if (respCt.includes("application/json") || respCt.includes("sarif+json")) {
        try {
          const parsed = JSON.parse(rawText);
          return {
            ok: resp.ok,
            status: resp.status,
            contentType: respCt,
            json: redactValue(parsed),
            text: null,
          };
        } catch {
          return {
            ok: false,
            status: 502,
            contentType: "application/json; charset=utf-8",
            json: { error_code: "CORE_INVALID_JSON", message: "Private core returned malformed JSON" },
            text: null,
          };
        }
      }
      return {
        ok: resp.ok,
        status: resp.status,
        contentType: respCt,
        json: null,
        text: redactText(rawText),
      };
    } catch (err) {
      const isTimeout = err && err.name === "AbortError";
      return {
        ok: false,
        status: 503,
        contentType: "application/json; charset=utf-8",
        json: {
          error_code: isTimeout ? "CORE_TIMEOUT_DEGRADED" : "CORE_UNAVAILABLE_DEGRADED",
          message: isTimeout
            ? "Private GMAF Core timed out; state unchanged or pending reconciliation"
            : "Private GMAF Core is currently unreachable",
        },
        text: null,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
