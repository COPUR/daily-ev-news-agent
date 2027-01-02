// Be careful: avoid matching generic keys like `max_tokens` or `prompt_tokens`.
// We only redact keys that are likely to contain credentials.
const SENSITIVE_KEY_RE = /(^|_)(api[_-]?key|access[_-]?token|refresh[_-]?token|bearer[_-]?token|token|secret|password)($|_)/i;
const SENSITIVE_KEY_EXACT_RE = /^(authorization|x[-_]?internal[-_]?authorization|confirmation|confirmationPhrase)$/i;

function isSensitiveKey(key: string) {
  return SENSITIVE_KEY_EXACT_RE.test(key) || SENSITIVE_KEY_RE.test(key);
}

// Known token prefixes and common high-signal formats. This is intentionally conservative:
// false positives are acceptable for UI/log redaction, but we still avoid redacting URLs.
// Note: OpenAI keys can be `sk-...`, `sk-proj-...`, `sk-svcacct-...` (hyphens/underscores).
const KNOWN_TOKEN_RE = /(hf_[A-Za-z0-9]{10,}|sk-[A-Za-z0-9_-]{10,}|ghp_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})/;
const JWT_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const BASE64ISH_RE = /^[A-Za-z0-9%+/_=-]{32,}$/;
const SCRYPT_HASH_RE = /^scrypt\$[A-Za-z0-9+/=_-]+\$[A-Za-z0-9+/=_-]+$/;
const RUNTIME_SECRET_ENVELOPE_RE = /^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

function looksLikeUrl(value: string) {
  return /^https?:\/\//i.test(value) || /^www\./i.test(value);
}

function isBuiltInTrendPackId(value: string): boolean {
  if (!/^(?:nvidia|tesla|openai|ev|sdv|general)_[a-z0-9_]+$/.test(value)) return false;
  return !value.includes("__") && !value.endsWith("_") && value.split("_").length >= 3;
}

function looksLikeSecretValue(value: string) {
  const v = value.trim();
  if (!v) return false;
  if (looksLikeUrl(v)) return false;
  // UUIDs (used widely as non-secret identifiers) should never be treated as secrets.
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) return false;
  // Common hash digests (md5/sha1/sha256) are frequently used as non-secret identifiers/dedupe keys.
  if (/^[0-9a-f]{32}$/i.test(v) || /^[0-9a-f]{40}$/i.test(v) || /^[0-9a-f]{64}$/i.test(v)) return false;
  // Built-in taxonomy trend-pack identifiers (lowercase snake_case under known taxonomy prefixes)
  // can exceed 32 chars (e.g. tesla_supervised_vs_unsupervised_l4) and must not be mistaken for base64 secrets.
  if (isBuiltInTrendPackId(v)) return false;
  if (SCRYPT_HASH_RE.test(v)) return true;
  if (RUNTIME_SECRET_ENVELOPE_RE.test(v)) return true;
  if (KNOWN_TOKEN_RE.test(v)) return true;
  if (JWT_RE.test(v) && v.length >= 60) return true;
  // Long, no-whitespace, base64-ish blobs (includes URL-encoded bearer tokens) are likely secrets.
  if (BASE64ISH_RE.test(v) && !v.includes("{") && !v.includes("}") && !v.includes("[") && !v.includes("]")) return true;
  return false;
}

export function redactSensitive(value: unknown): unknown {
  if (value == null) return value;

  if (typeof value === "string") {
    if (looksLikeSecretValue(value)) {
      return "[REDACTED]";
    }
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => redactSensitive(item));
  }

  if (typeof value === "object") {
    const output: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (isSensitiveKey(key)) {
        output[key] = "[REDACTED]";
      } else {
        output[key] = redactSensitive(val);
      }
    }
    return output;
  }

  return value;
}

export function findSensitivePaths(value: unknown, path = "$"): string[] {
  if (value == null) return [];

  if (typeof value === "string") {
    return looksLikeSecretValue(value) ? [path] : [];
  }

  if (Array.isArray(value)) {
    const hits: string[] = [];
    for (let idx = 0; idx < value.length; idx += 1) {
      hits.push(...findSensitivePaths(value[idx], `${path}[${idx}]`));
    }
    return hits;
  }

  if (typeof value === "object") {
    const hits: string[] = [];
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      const next = `${path}.${key}`;
      if (isSensitiveKey(key)) {
        hits.push(next);
      } else {
        hits.push(...findSensitivePaths(val, next));
      }
    }
    return hits;
  }

  return [];
}
