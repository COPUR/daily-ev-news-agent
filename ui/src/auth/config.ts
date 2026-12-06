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

function parseAbsoluteHttpUrl(value: string, label: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${label} must be an absolute HTTP(S) URL.`);
  }
  if (
    !["http:", "https:"].includes(parsed.protocol)
    || parsed.username
    || parsed.password
    || parsed.hash
  ) {
    throw new Error(`${label} must be a credential-free HTTP(S) URL.`);
  }
  return parsed;
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (normalized === "localhost" || normalized === "::1") return true; // 12f-allow: loopback hostname predicate
  const octets = normalized.split(".").map((value) => Number(value));
  return octets.length === 4
    && octets.every((value) => Number.isInteger(value) && value >= 0 && value <= 255)
    && octets[0] === 127;
}

function requireSecureOrLoopback(url: URL, browserOrigin: URL, label: string) {
  if (url.protocol === "https:") return;
  if (url.protocol === "http:" && isLoopbackHostname(url.hostname) && isLoopbackHostname(browserOrigin.hostname)) return;
  throw new Error(`${label} must use HTTPS outside an exact loopback development environment.`);
}

export function validateUiAuthConfig(config: UiAuthConfig, browserOriginValue: string): UiAuthConfig {
  const browserOrigin = parseAbsoluteHttpUrl(browserOriginValue, "Browser origin");
  const apiUrl = parseAbsoluteHttpUrl(config.apiBaseUrl, "VITE_API_BASE_URL");
  requireSecureOrLoopback(apiUrl, browserOrigin, "VITE_API_BASE_URL");

  if (config.authDisabled && !isLoopbackHostname(browserOrigin.hostname)) {
    throw new Error("VITE_AUTH_DISABLED is allowed only on an exact loopback development origin.");
  }

  if (!config.authDisabled) {
    if (!config.issuer) throw new Error("VITE_KEYCLOAK_ISSUER is required.");
    const issuerUrl = parseAbsoluteHttpUrl(config.issuer, "VITE_KEYCLOAK_ISSUER");
    requireSecureOrLoopback(issuerUrl, browserOrigin, "VITE_KEYCLOAK_ISSUER");
    if (issuerUrl.search) throw new Error("VITE_KEYCLOAK_ISSUER must not contain a query string.");
    if (!config.clientId || config.clientId.length > 200) {
      throw new Error("VITE_KEYCLOAK_CLIENT_ID must be a non-empty bounded identifier.");
    }
    if (!new Set(config.scopes.split(/\s+/).filter(Boolean)).has("openid")) {
      throw new Error("VITE_KEYCLOAK_SCOPES must include openid.");
    }

    for (const [label, value] of [
      ["VITE_KEYCLOAK_REDIRECT_URI", config.redirectUri],
      ["VITE_KEYCLOAK_POST_LOGOUT_REDIRECT_URI", config.postLogoutRedirectUri],
    ] as const) {
      const redirect = parseAbsoluteHttpUrl(value, label);
      requireSecureOrLoopback(redirect, browserOrigin, label);
      if (redirect.origin !== browserOrigin.origin) {
        throw new Error(`${label} must use the exact browser origin.`);
      }
      if (redirect.search) throw new Error(`${label} must not contain a query string.`);
    }
  }

  const legacyDashboardUrl = parseAbsoluteHttpUrl(config.legacyDashboardUrl, "VITE_LEGACY_DASHBOARD_URL");
  requireSecureOrLoopback(legacyDashboardUrl, browserOrigin, "VITE_LEGACY_DASHBOARD_URL");
  return config;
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

  return validateUiAuthConfig({
    apiBaseUrl,
    authDisabled,
    issuer,
    clientId,
    scopes,
    redirectUri,
    postLogoutRedirectUri,
    legacyDashboardUrl,
  }, window.location.origin);
}
