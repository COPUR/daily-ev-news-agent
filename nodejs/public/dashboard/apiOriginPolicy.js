function isLoopbackHostname(hostname) {
  const normalized = String(hostname || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "localhost" || normalized === "127.0.0.1" || normalized === "::1";
}

export function apiBaseFromDashboardLocation(locationLike) {
  const origin = String(locationLike?.origin || "").replace(/\/+$/, "");
  const pathname = String(locationLike?.pathname || "");
  // Remote IDEs can serve the dashboard beneath a path prefix such as /proxy/8000.
  const match = pathname.match(/^(.*)\/dashboard(?:\/.*)?$/);
  const prefix = match?.[1] ? String(match[1]).replace(/\/+$/, "") : "";
  return `${origin}${prefix}`;
}

export function normalizeTrustedApiBase(rawValue, locationLike) {
  const raw = String(rawValue || "").trim();
  if (!raw) throw new Error("A trusted dashboard API base is required.");
  if (raw.startsWith("//") || (!/^https?:\/\//i.test(raw) && !raw.startsWith("/"))) {
    throw new Error("The trusted dashboard API base must be an absolute HTTP(S) URL or a root-relative path.");
  }

  let pageOrigin;
  let parsed;
  try {
    pageOrigin = new URL(String(locationLike?.origin || "")).origin;
    parsed = new URL(raw, `${pageOrigin}/`);
  } catch {
    throw new Error("The trusted dashboard API base is invalid.");
  }

  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("The trusted dashboard API base cannot contain credentials, a query, or a fragment.");
  }
  const secureTransport = parsed.protocol === "https:"
    || (parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname));
  if (!secureTransport) {
    throw new Error("The trusted dashboard API base must use HTTPS except on loopback.");
  }

  return parsed.toString().replace(/\/+$/, "");
}

export function resolveTrustedApiBase(locationLike, configuredApiBase = "") {
  const configured = String(configuredApiBase || "").trim();
  return normalizeTrustedApiBase(
    configured || apiBaseFromDashboardLocation(locationLike),
    locationLike,
  );
}

export function trustedApiRequestUrl(apiBase, requestPath) {
  const path = String(requestPath || "");
  if (/^https?:\/\//i.test(path) || path.startsWith("//")) {
    throw new Error("Dashboard API requests must use relative paths.");
  }
  const relativePath = path.startsWith("/") ? path : `/${path}`;
  return `${String(apiBase || "").replace(/\/+$/, "")}${relativePath}`;
}
