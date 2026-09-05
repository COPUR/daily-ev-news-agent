import net from "node:net";

/**
 * Canonicalize an address already selected by Express' trusted-proxy policy.
 * This helper never parses X-Forwarded-For; callers must pass request.ip or the
 * direct socket address only.
 */
export function canonicalizeClientIp(rawValue: unknown): string {
  let value = String(rawValue ?? "").trim();
  if (!value || value.includes(",")) return "unknown";

  const bracketed = value.match(/^\[([^\]]+)](?::\d+)?$/);
  if (bracketed) value = bracketed[1] || "";
  const zoneIndex = value.indexOf("%");
  if (zoneIndex >= 0) value = value.slice(0, zoneIndex);
  if (value.toLowerCase().startsWith("::ffff:")) {
    const mapped = value.slice("::ffff:".length);
    if (net.isIP(mapped) === 4) return mapped;
  }

  const family = net.isIP(value);
  if (family === 4) return value;
  if (family !== 6) return "unknown";
  try {
    const hostname = new URL(`http://[${value}]/`).hostname;
    return hostname.slice(1, -1).toLowerCase();
  } catch {
    return "unknown";
  }
}
