/**
 * Cryptographic helpers (Node.js 24 node:crypto stdlib only):
 * - HMAC-SHA256 service-to-service request signing matching Private GMAF Core
 * - AES-256-GCM encrypted HttpOnly session cookie sealing/unsealing
 * - Constant-time CSRF verification
 */
import crypto from "node:crypto";

export function sha256Hex(bufOrStr) {
  return crypto.createHash("sha256").update(bufOrStr).digest("hex");
}

export function signServiceRequest({ method, path, timestamp, bodyBuffer, serviceSecret }) {
  const bodySha = sha256Hex(bodyBuffer || Buffer.alloc(0));
  const msg = `${String(method).toUpperCase()}\n${path}\n${timestamp}\n${bodySha}`;
  return crypto.createHmac("sha256", serviceSecret).update(msg, "utf8").digest("hex");
}

function deriveAesKey(secret) {
  return crypto.createHash("sha256").update(`glow-host-session-v1:${secret}`, "utf8").digest();
}

export function sealSessionCookie(payloadObj, sessionSecret) {
  const key = deriveAesKey(sessionSecret);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const plain = Buffer.from(JSON.stringify(payloadObj), "utf8");
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, ct]).toString("base64url");
}

export function unsealSessionCookie(cookieVal, sessionSecret) {
  if (!cookieVal || typeof cookieVal !== "string") return null;
  try {
    const raw = Buffer.from(cookieVal, "base64url");
    if (raw.length < 12 + 16 + 2) return null;
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const ct = raw.subarray(28);
    const key = deriveAesKey(sessionSecret);
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ct), decipher.final()]);
    const obj = JSON.parse(plain.toString("utf8"));
    return obj && typeof obj === "object" ? obj : null;
  } catch {
    return null;
  }
}

export function randomTokenHex(bytes = 24) {
  return crypto.randomBytes(bytes).toString("hex");
}

export function timingSafeEqualStr(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export function parseCookies(cookieHeader) {
  const map = Object.create(null);
  if (!cookieHeader || typeof cookieHeader !== "string") return map;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) map[k] = v;
  }
  return map;
}
