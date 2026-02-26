import { redactSensitive } from "./redact.js";

const SENSITIVE_PARAM_KEY_RE =
  /(^|_)(api[_-]?key|access[_-]?token|refresh[_-]?token|bearer[_-]?token|token|secret|password|hash|encryptedvalue)($|_)/i;

function isSensitiveParamKey(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const normalized = value.trim().replace(/["'`]/g, "").toLowerCase();
  if (!normalized) return false;
  return SENSITIVE_PARAM_KEY_RE.test(normalized);
}

function redactPrismaParamValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    const output: unknown[] = [];
    for (let index = 0; index < value.length; index += 1) {
      const item = value[index];
      const previous = index > 0 ? value[index - 1] : null;
      if (typeof item === "string" && isSensitiveParamKey(previous)) {
        output.push("[REDACTED]");
      } else {
        output.push(redactPrismaParamValue(item));
      }
    }
    return output;
  }

  if (value && typeof value === "object") {
    const objectValue = value as Record<string, unknown>;
    const output: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(objectValue)) {
      if (isSensitiveParamKey(key)) {
        output[key] = "[REDACTED]";
      } else {
        output[key] = redactPrismaParamValue(nested);
      }
    }
    return output;
  }

  return redactSensitive(value);
}

export function sanitizePrismaParamsForLog(rawParams: string): string {
  const normalized = String(rawParams || "");
  if (!normalized.trim()) return normalized;
  try {
    const parsed = JSON.parse(normalized);
    const redacted = redactPrismaParamValue(parsed);
    return JSON.stringify(redacted);
  } catch {
    return String(redactSensitive(normalized));
  }
}
