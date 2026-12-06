const SENSITIVE_KEY_RE = /(^|_)(api[_-]?key|access[_-]?token|refresh[_-]?token|bearer[_-]?token|token|secret|password)($|_)/i;
const KNOWN_TOKEN_RE = /(?<![A-Za-z0-9-])(?:hf_[A-Za-z0-9]{10,}|sk-[A-Za-z0-9_-]{10,}|ghp_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})/;
const JWT_RE = /[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}/;
const BASE64ISH_RE = /[A-Za-z0-9%+/_=-]{48,}/;

function stringContainsSecret(value: string): boolean {
  const text = value.trim();
  if (!text || /^https?:\/\//i.test(text)) return false;
  if (KNOWN_TOKEN_RE.test(text) || JWT_RE.test(text)) return true;
  const withoutUrls = text.replace(/https?:\/\/[^\s]+/gi, " ");
  const candidates = withoutUrls.match(/[A-Za-z0-9%+/_=-]{48,}/g) || [];
  return candidates.some((candidate) =>
    /[a-z]/.test(candidate)
    && /[A-Z]/.test(candidate)
    && /\d/.test(candidate)
    && /[%+/_=-]/.test(candidate));
}

export function containsPublishingSecret(value: unknown): boolean {
  if (value == null) return false;
  if (typeof value === "string") return stringContainsSecret(value);
  if (Array.isArray(value)) return value.some(containsPublishingSecret);
  if (typeof value === "object") {
    return Object.entries(value as Record<string, unknown>)
      .some(([key, child]) => SENSITIVE_KEY_RE.test(key) || containsPublishingSecret(child));
  }
  return false;
}

export function redactPublishingData(value: unknown): unknown {
  if (value == null) return value;
  if (typeof value === "string") return stringContainsSecret(value) ? "[REDACTED]" : value;
  if (Array.isArray(value)) return value.map(redactPublishingData);
  if (typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, child]) => [
      key,
      SENSITIVE_KEY_RE.test(key) ? "[REDACTED]" : redactPublishingData(child),
    ]));
  }
  return value;
}
