import net from "node:net";
import { canonicalizeClientIp } from "../security/clientIp.js";

function loopbackHostname(hostname: string): boolean {
  return ["127.0.0.1", "localhost", "[::1]"].includes(String(hostname || "").toLowerCase());
}

function normalizedBindHost(rawValue: string): string {
  const value = String(rawValue || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (value === "localhost" || net.isIP(value) !== 0) return value;
  throw new Error("EDITORIAL_MCP_HTTP_HOST must be localhost or a literal IP address.");
}

function normalizedExactProxyAddresses(rawValue: string): string[] {
  const values = String(rawValue || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (values.length > 16) throw new Error("EDITORIAL_MCP_TRUSTED_PROXY_CIDRS_CSV exceeds 16 entries.");
  return [...new Set(values.map((value) => {
    const separator = value.lastIndexOf("/");
    const address = separator > 0 ? value.slice(0, separator) : "";
    const prefix = separator > 0 ? Number(value.slice(separator + 1)) : Number.NaN;
    const family = net.isIP(address);
    if ((family === 4 && prefix !== 32) || (family === 6 && prefix !== 128) || family === 0) {
      throw new Error("EDITORIAL_MCP_TRUSTED_PROXY_CIDRS_CSV must contain only exact /32 or /128 proxy addresses.");
    }
    const normalized = canonicalizeClientIp(address);
    if (normalized === "unknown" || normalized === "0.0.0.0" || normalized === "::") {
      throw new Error("EDITORIAL_MCP_TRUSTED_PROXY_CIDRS_CSV contains an invalid proxy address.");
    }
    return normalized;
  }))];
}

export function normalizeEditorialMcpPublicUrl(rawValue: string): URL {
  let publicUrl: URL;
  try {
    publicUrl = new URL(String(rawValue || "").trim());
  } catch {
    throw new Error("EDITORIAL_MCP_PUBLIC_URL must be an absolute URL.");
  }
  if (publicUrl.username || publicUrl.password) {
    throw new Error("EDITORIAL_MCP_PUBLIC_URL must not contain URL credentials.");
  }
  if (publicUrl.pathname !== "/mcp" || publicUrl.search || publicUrl.hash) {
    throw new Error("EDITORIAL_MCP_PUBLIC_URL must end with the exact /mcp resource path.");
  }
  const loopback = loopbackHostname(publicUrl.hostname);
  if (!loopback && (publicUrl.protocol !== "https:" || (publicUrl.port && publicUrl.port !== "443"))) {
    throw new Error("Public editorial MCP requires standard-port HTTPS.");
  }
  if (loopback && publicUrl.protocol !== "http:" && publicUrl.protocol !== "https:") {
    throw new Error("Loopback editorial MCP requires HTTP or HTTPS.");
  }
  // URL removes an explicit default port, giving metadata one canonical form.
  return new URL(publicUrl.toString());
}

export function isEditorialMcpLoopbackUrl(value: URL): boolean {
  return loopbackHostname(value.hostname);
}

export type EditorialMcpNetworkBoundary = {
  host: string;
  trustedProxyAddresses: string[];
};

/**
 * Prevent a loopback metadata URL from disguising a network-wide plaintext
 * listener. Public HTTPS may bind beyond loopback only when every direct TCP
 * peer is constrained to an explicit, exact reverse-proxy address.
 */
export function normalizeEditorialMcpNetworkBoundary(input: {
  host: string;
  publicUrl: URL;
  trustedProxyCidrsCsv?: string;
}): EditorialMcpNetworkBoundary {
  const host = normalizedBindHost(input.host);
  const trustedProxyAddresses = normalizedExactProxyAddresses(input.trustedProxyCidrsCsv || "");
  const publicHost = input.publicUrl.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const publicIsLoopback = isEditorialMcpLoopbackUrl(input.publicUrl);
  const bindIsLoopback = host === "localhost" || host === "127.0.0.1" || host === "::1";

  if (publicIsLoopback && (!bindIsLoopback || host !== publicHost)) {
    throw new Error("Loopback EDITORIAL_MCP_PUBLIC_URL requires the same exact loopback EDITORIAL_MCP_HTTP_HOST.");
  }
  if (!publicIsLoopback && !bindIsLoopback && trustedProxyAddresses.length === 0) {
    throw new Error("Non-loopback editorial MCP binding requires exact trusted HTTPS reverse-proxy CIDRs.");
  }
  return { host, trustedProxyAddresses };
}

export function isEditorialMcpTrustedProxyPeer(peer: unknown, trustedProxyAddresses: string[]): boolean {
  if (trustedProxyAddresses.length === 0) return true;
  return trustedProxyAddresses.includes(canonicalizeClientIp(peer));
}

/**
 * Editorial approval records and publisher credentials are not tenant-keyed.
 * Keep this connector unavailable in pooled deployments until that complete
 * domain/repository boundary is implemented instead of offering partial
 * session-only isolation.
 */
export function requireEditorialMcpSingleTenant(rawValue: unknown): "single-tenant" {
  if (String(rawValue || "").trim().toLowerCase() !== "single-tenant") {
    throw new Error("EDITORIAL_MCP_TENANCY_MODE=single-tenant is required; pooled tenancy is not supported.");
  }
  return "single-tenant";
}
