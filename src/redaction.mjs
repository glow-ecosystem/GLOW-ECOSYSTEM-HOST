/**
 * Public-boundary egress redaction filter (K04).
 * Ensures no accidental internal workstation/server paths or live secret patterns
 * ever escape the Public HOST boundary to browsers or API clients.
 */

const INTERNAL_PATH_RE = /\/(?:glow|glow-sandbox|home\/[A-Za-z0-9._-]+|var\/lib|etc)\/[^\s"'<>|\\]+/g;
const SECRET_PATTERNS = [
  ["PEM_PRIVATE_KEY", /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g],
  ["PEM_HEADER", /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g],
  ["OPENAI_KEY", /\bsk-(?:proj-)?[A-Za-z0-9_-]{24,}\b/g],
  ["GITHUB_PAT", /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b/g],
  ["AWS_ACCESS_KEY", /\bAKIA[0-9A-Z]{16}\b/g],
];

export function redactText(text) {
  if (typeof text !== "string") return text;
  let out = text.replace(INTERNAL_PATH_RE, "<REDACTED_INTERNAL_PATH>");
  for (const [label, re] of SECRET_PATTERNS) {
    out = out.replace(re, `<REDACTED_${label}>`);
  }
  return out;
}

export function redactValue(val) {
  if (typeof val === "string") return redactText(val);
  if (Array.isArray(val)) return val.map(redactValue);
  if (val && typeof val === "object") {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = redactValue(v);
    }
    return out;
  }
  return val;
}
