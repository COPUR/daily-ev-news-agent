export function hasActiveInternalAuthSession(session, nowMs = Date.now()) {
  const token = String(session?.token || "").trim();
  const expiresAtMs = Date.parse(String(session?.expiresAt || ""));
  return Boolean(token) && Number.isFinite(expiresAtMs) && expiresAtMs > nowMs;
}

export function isInternalAuthFailure(error) {
  if (Number(error?.httpStatus) === 401) return true;
  const message = String(error instanceof Error ? error.message : error);
  return /\b401\b[\s\S]*(auth_required|invalid_token|bearer token is required)/i.test(message);
}
