const ASYMMETRIC_JWT_ALGORITHMS = [
  "RS256",
  "RS384",
  "RS512",
  "PS256",
  "PS384",
  "PS512",
  "ES256",
  "ES384",
  "ES512",
  "EdDSA",
] as const;

export const ALLOWED_ASYMMETRIC_JWT_ALGORITHMS: readonly string[] = Object.freeze([
  ...ASYMMETRIC_JWT_ALGORITHMS,
]);

type TransportPolicy = {
  allowHttpLoopback?: boolean;
};

function isLoopbackHostname(hostname: string): boolean {
  const value = String(hostname || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (value === "localhost" || value === "::1") return true; // 12f-allow: loopback hostname predicate
  if (!/^127(?:\.\d{1,3}){3}$/.test(value)) return false;
  return value.split(".").every((octet) => Number(octet) >= 0 && Number(octet) <= 255);
}

function secureUrl(raw: string, label: string, policy: TransportPolicy): URL {
  let url: URL;
  try {
    url = new URL(String(raw || "").trim());
  } catch {
    throw new Error(`${label} must be an absolute URL`);
  }
  if (url.username || url.password) throw new Error(`${label} must not contain credentials`);
  if (url.hash) throw new Error(`${label} must not contain a fragment`);
  const permittedLoopbackHttp = policy.allowHttpLoopback === true
    && url.protocol === "http:"
    && isLoopbackHostname(url.hostname);
  if (url.protocol !== "https:" && !permittedLoopbackHttp) {
    throw new Error(`${label} must use HTTPS${policy.allowHttpLoopback ? " (except loopback HTTP)" : ""}`);
  }
  return url;
}

export function assertAllowedAsymmetricJwtAlgorithm(algorithm: unknown, label = "JWT"): string {
  const value = String(algorithm || "").trim();
  if (!ALLOWED_ASYMMETRIC_JWT_ALGORITHMS.includes(value)) {
    throw new Error(`${label} alg is not in the asymmetric allowlist`);
  }
  return value;
}

export function normalizeOidcIssuer(raw: string, policy: TransportPolicy = {}): string {
  const url = secureUrl(raw, "OIDC issuer", policy);
  if (url.search) throw new Error("OIDC issuer must not contain a query");
  url.pathname = url.pathname.replace(/\/+$/, "") || "/";
  return url.toString().replace(/\/$/, "");
}

export function normalizeOAuthPublicOrigin(raw: string, policy: TransportPolicy = {}): string {
  const url = secureUrl(raw, "OAuth public origin", policy);
  if (url.pathname !== "/" || url.search) {
    throw new Error("OAuth public origin must contain only scheme, host, and optional port");
  }
  return url.origin;
}

export function normalizeIssuerBoundJwksUri(args: {
  issuer: string;
  jwksUri: string;
  allowHttpLoopback?: boolean;
}): string {
  const policy = { allowHttpLoopback: args.allowHttpLoopback };
  const issuer = new URL(normalizeOidcIssuer(args.issuer, policy));
  const jwks = secureUrl(args.jwksUri, "OIDC JWKS URI", policy);
  if (jwks.search) throw new Error("OIDC JWKS URI must not contain a query");
  if (jwks.origin !== issuer.origin) {
    throw new Error("OIDC JWKS URI must use the issuer origin");
  }

  const issuerPath = issuer.pathname.replace(/\/+$/, "") || "/";
  const jwksPath = jwks.pathname.replace(/\/+$/, "") || "/";
  if (issuerPath !== "/" && jwksPath !== issuerPath && !jwksPath.startsWith(`${issuerPath}/`)) {
    throw new Error("OIDC JWKS URI must be within the issuer path");
  }
  return jwks.toString();
}

export function buildCanonicalDpopHtu(publicOrigin: string, requestTarget: string): string {
  const rawTarget = String(requestTarget || "").trim();
  if (!rawTarget.startsWith("/") || rawTarget.startsWith("//")) {
    throw new Error("DPoP request target must be an origin-relative path");
  }
  const parsedTarget = new URL(rawTarget, "http://request-target.invalid");
  const result = new URL(publicOrigin);
  result.pathname = parsedTarget.pathname;
  result.search = "";
  result.hash = "";
  return result.toString();
}
