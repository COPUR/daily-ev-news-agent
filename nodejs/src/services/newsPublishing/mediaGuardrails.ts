import { promises as dns } from "node:dns";
import net from "node:net";

const MEDIA_KEY_RE = /(image|thumbnail|media|enclosure|photo|picture|og:image)/i;
const SENSITIVE_QUERY_KEY_RE = /(token|secret|signature|credential|password|api[_-]?key|access[_-]?key)/i;

function isPrivateIpv4(address: string): boolean {
  const octets = address.split(".").map(Number);
  if (octets.length !== 4 || octets.some((value) => !Number.isInteger(value))) return true;
  return octets[0] === 10
    || octets[0] === 127
    || octets[0] === 0
    || (octets[0] === 169 && octets[1] === 254)
    || (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31)
    || (octets[0] === 192 && octets[1] === 168)
    || (octets[0] === 192 && octets[1] === 0 && octets[2] === 0)
    || (octets[0] === 192 && octets[1] === 0 && octets[2] === 2)
    || (octets[0] === 198 && (octets[1] === 18 || octets[1] === 19))
    || (octets[0] === 198 && octets[1] === 51 && octets[2] === 100)
    || (octets[0] === 203 && octets[1] === 0 && octets[2] === 113)
    || (octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127)
    || octets[0] >= 224;
}

export function isPrivateNetworkAddress(address: string): boolean {
  const normalized = address.toLowerCase().split("%")[0];
  const family = net.isIP(normalized);
  if (family === 4) return isPrivateIpv4(normalized);
  if (family !== 6) return true;
  if (normalized.startsWith("::ffff:")) {
    const mapped = normalized.slice("::ffff:".length);
    return net.isIP(mapped) !== 4 || isPrivateIpv4(mapped);
  }
  return normalized === "::1"
    || normalized === "::"
    || normalized.startsWith("fc")
    || normalized.startsWith("fd")
    || normalized.startsWith("fe8")
    || normalized.startsWith("fe9")
    || normalized.startsWith("fea")
    || normalized.startsWith("feb")
    || normalized.startsWith("ff");
}

export async function validatePublicImageUrl(
  rawUrl: string,
  lookup: typeof dns.lookup = dns.lookup,
): Promise<string | null> {
  let parsed: URL;
  try {
    parsed = new URL(String(rawUrl || "").trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) return null;
  if (parsed.port && parsed.port !== "443") return null;
  const hostname = parsed.hostname.toLowerCase();
  if (!hostname || hostname === "localhost" || hostname.endsWith(".local") || hostname.endsWith(".internal")) return null;
  if ([...parsed.searchParams.keys()].some((key) => SENSITIVE_QUERY_KEY_RE.test(key))) return null;
  if (net.isIP(hostname) && isPrivateNetworkAddress(hostname)) return null;

  try {
    const addresses = await lookup(hostname, { all: true, verbatim: true });
    if (!addresses.length || addresses.some((entry) => isPrivateNetworkAddress(entry.address))) return null;
  } catch {
    return null;
  }
  return parsed.toString();
}

export function extractMediaCandidate(rawPayload: unknown): string | null {
  let value = rawPayload;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }

  const queue: Array<{ value: unknown; key: string; depth: number }> = [{ value, key: "", depth: 0 }];
  let visited = 0;
  while (queue.length && visited < 200) {
    const current = queue.shift()!;
    visited += 1;
    if (current.depth > 6 || current.value == null) continue;
    if (typeof current.value === "string" && MEDIA_KEY_RE.test(current.key) && /^https:\/\//i.test(current.value.trim())) {
      return current.value.trim();
    }
    if (Array.isArray(current.value)) {
      current.value.forEach((item) => queue.push({ value: item, key: current.key, depth: current.depth + 1 }));
      continue;
    }
    if (typeof current.value === "object") {
      Object.entries(current.value as Record<string, unknown>).forEach(([key, child]) => {
        queue.push({ value: child, key: `${current.key}.${key}`, depth: current.depth + 1 });
      });
    }
  }
  return null;
}

export async function resolveValidatedMediaUrl(rawPayload: unknown): Promise<string | null> {
  const candidate = extractMediaCandidate(rawPayload);
  return candidate ? validatePublicImageUrl(candidate) : null;
}
