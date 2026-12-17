function normalizedCompatibilityPath(rawPath: string): string {
  const rawPathname = String(rawPath || "/").split("?", 1)[0] || "/";
  const pathname = (rawPathname.length > 1 ? rawPathname.replace(/\/+$/, "") : rawPathname).toLowerCase();
  if (pathname === "/api") return "/";
  return pathname.startsWith("/api/") ? pathname.slice(4) : pathname;
}

export function boundedHttpRequestId(rawValue: unknown, fallback: () => string): string {
  const candidate = typeof rawValue === "string" ? rawValue.trim() : "";
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(candidate) ? candidate : fallback();
}

export function isRoutineHealthProbePath(rawPath: string): boolean {
  const path = normalizedCompatibilityPath(rawPath);
  return path === "/health" || path === "/ready";
}

export function requiresNoStoreResponse(rawPath: string): boolean {
  const path = normalizedCompatibilityPath(rawPath);
  return path === "/authenticate"
    || path === "/logout"
    || path.startsWith("/auth/passkeys")
    || path === "/business"
    || path.startsWith("/system/secrets")
    || path.startsWith("/system/config")
    || path.startsWith("/system/logs")
    || path === "/system/metrics"
    || path === "/system/recovery"
    || path === "/system/setup-readiness"
    || path.startsWith("/oauth/x")
    || path.startsWith("/catalog/")
    || path === "/pipeline/preflight"
    || path === "/pipeline/runs"
    || path.startsWith("/pipeline/runs/")
    || path === "/local-llm"
    || path.startsWith("/local-llm/")
    || path === "/epdk"
    || path.startsWith("/epdk/")
    || path === "/den"
    || path.startsWith("/den/")
    || path.startsWith("/media/video/")
    || path === "/vault"
    || path.startsWith("/vault/");
}

function containsCredentialMaterial(rawPath: string): boolean {
  const path = normalizedCompatibilityPath(rawPath);
  return path === "/authenticate"
    || path.startsWith("/auth/passkeys")
    || path.startsWith("/system/secrets")
    || path.startsWith("/system/config")
    || path.startsWith("/oauth/x");
}

/**
 * Request logs record shape only, never body values. Route-specific credential
 * bodies are suppressed completely so an innocently named field such as
 * `value` cannot bypass generic secret-pattern redaction.
 */
export function summarizeHttpRequestBodyForLog(rawPath: string, body: unknown): unknown {
  if (containsCredentialMaterial(rawPath)) return "[REDACTED]";
  if (body == null) return { kind: "empty" };
  if (Array.isArray(body)) return { kind: "array", length: body.length };
  if (typeof body === "object") {
    const keys = Object.keys(body as Record<string, unknown>);
    return {
      kind: "object",
      fieldCount: keys.length,
      fields: keys.slice(0, 32),
      truncated: keys.length > 32,
    };
  }
  if (typeof body === "string") return { kind: "string", length: body.length };
  return { kind: typeof body };
}
