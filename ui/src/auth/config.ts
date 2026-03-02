export type UiAuthConfig = {
  apiBaseUrl: string;
  authDisabled: boolean;
  issuer: string;
  clientId: string;
  scopes: string;
  redirectUri: string;
  postLogoutRedirectUri: string;
  legacyDashboardUrl: string;
};

function normalizeUrl(value: string): string {
  return String(value || "").trim().replace(/\/+$/, "");
}

function parseBooleanFlag(value: unknown, fallback = false): boolean {
  const normalized = String(value ?? "").trim().toLowerCase();
  if (!normalized) return fallback;
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return fallback;
}

export function loadUiAuthConfig(): UiAuthConfig {
  const apiBaseUrl = normalizeUrl(import.meta.env.VITE_API_BASE_URL || "http://127.0.0.1:8000");
  const authDisabled = parseBooleanFlag(import.meta.env.VITE_AUTH_DISABLED, false);
  const issuer = normalizeUrl(import.meta.env.VITE_KEYCLOAK_ISSUER || "");
  const clientId = String(import.meta.env.VITE_KEYCLOAK_CLIENT_ID || "daily-ev-spa").trim();
  const scopes = String(import.meta.env.VITE_KEYCLOAK_SCOPES || "openid").trim();
  const redirectUri = String(import.meta.env.VITE_KEYCLOAK_REDIRECT_URI || `${window.location.origin}/`).trim();
  const postLogoutRedirectUri = String(
    import.meta.env.VITE_KEYCLOAK_POST_LOGOUT_REDIRECT_URI || `${window.location.origin}/`,
  ).trim();
  const legacyDashboardUrl = String(import.meta.env.VITE_LEGACY_DASHBOARD_URL || `${apiBaseUrl}/dashboard/`).trim();

  if (!authDisabled && !issuer) {
    throw new Error("VITE_KEYCLOAK_ISSUER is required.");
  }

  return {
    apiBaseUrl,
    authDisabled,
    issuer,
    clientId,
    scopes,
    redirectUri,
    postLogoutRedirectUri,
    legacyDashboardUrl,
  };
}
