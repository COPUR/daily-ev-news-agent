import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import axios, { type AxiosRequestConfig } from "axios";

export class PublicHttpPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PublicHttpPolicyError";
  }
}

export type DnsLookup = typeof dns.promises.lookup;
export type PublicHttpTransport = (
  url: string,
  config: AxiosRequestConfig,
) => Promise<{ status: number; data: unknown; headers: Record<string, unknown> }>;

export type PublicHttpBinaryTransport = (
  url: string,
  config: AxiosRequestConfig,
) => Promise<{ status: number; data: unknown; headers: Record<string, unknown> }>;

export type PublicHttpRetryPolicy = {
  maxAttempts: number;
  retryableStatusCodes: number[];
  terminalStatusCodes: number[];
  retryNetworkErrors?: boolean;
};

export type PublicHttpAuthorizationDecision = {
  allowed: boolean;
  reason?: string | null;
};

export const SCRAPER_HTTP_RETRY_POLICY: Readonly<PublicHttpRetryPolicy> = {
  maxAttempts: 2,
  retryableStatusCodes: [408, 500, 502, 504],
  terminalStatusCodes: [401, 403, 429, 451, 503],
  retryNetworkErrors: false,
};

type ResolvedAddress = { address: string; family: number };

export function createPinnedLookup(pinned: ResolvedAddress) {
  return (_hostname: string, options: dns.LookupOneOptions | dns.LookupAllOptions, callback: (...args: any[]) => void) => {
    if (options && typeof options === "object" && options.all) {
      callback(null, [{ address: pinned.address, family: pinned.family }]);
      return;
    }
    callback(null, pinned.address, pinned.family);
  };
}

function parseIpv4Bytes(address: string): number[] | null {
  const parts = address.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return null;
  return parts;
}

function isPrivateIpv4Bytes(parts: number[]): boolean {
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a, b] = parts;
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) || (a === 192 && b === 0 && parts[2] === 0) ||
    (a === 192 && b === 0 && parts[2] === 2) || (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && parts[2] === 100) || (a === 203 && b === 0 && parts[2] === 113) || a >= 224;
}

export type CanonicalIpAddress = {
  address: string;
  family: 4 | 6;
  bytes: readonly number[];
};

/** Parse an IP literal to canonical bytes before applying network policy. */
export function canonicalIpAddress(raw: string): CanonicalIpAddress | null {
  const address = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .split("%", 1)[0] || "";
  const family = net.isIP(address);
  if (family === 4) {
    const bytes = parseIpv4Bytes(address);
    return bytes ? { address, family: 4, bytes } : null;
  }
  if (family !== 6) return null;

  let expanded = address;
  if (expanded.includes(".")) {
    const lastColon = expanded.lastIndexOf(":");
    const ipv4 = parseIpv4Bytes(expanded.slice(lastColon + 1));
    if (lastColon < 0 || !ipv4) return null;
    expanded = `${expanded.slice(0, lastColon)}:${((ipv4[0] << 8) | ipv4[1]).toString(16)}:${((ipv4[2] << 8) | ipv4[3]).toString(16)}`;
  }

  const halves = expanded.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const omitted = 8 - left.length - right.length;
  if ((halves.length === 1 && omitted !== 0) || (halves.length === 2 && omitted < 1)) return null;
  const groups = [...left, ...Array(Math.max(0, omitted)).fill("0"), ...right];
  if (groups.length !== 8 || groups.some((group) => !/^[0-9a-f]{1,4}$/i.test(group))) return null;
  const bytes = groups.flatMap((group) => {
    const value = Number.parseInt(group, 16);
    return [value >> 8, value & 0xff];
  });
  return { address, family: 6, bytes };
}

export function ipv4BytesEmbeddedInIpv6(bytes: readonly number[]): number[] | null {
  if (bytes.length !== 16) return null;
  const ipv4Mapped = bytes.slice(0, 10).every((value) => value === 0)
    && bytes[10] === 0xff
    && bytes[11] === 0xff;
  const ipv4Compatible = bytes.slice(0, 12).every((value) => value === 0);
  if (ipv4Mapped || ipv4Compatible) return [...bytes.slice(12, 16)];

  // RFC 6052 well-known and local-use NAT64 prefixes. Treat the embedded
  // destination according to IPv4 policy so metadata/private space stays blocked.
  const wellKnownNat64 = bytes[0] === 0x00 && bytes[1] === 0x64
    && bytes[2] === 0xff && bytes[3] === 0x9b
    && bytes.slice(4, 12).every((value) => value === 0);
  const localNat64 = bytes[0] === 0x00 && bytes[1] === 0x64
    && bytes[2] === 0xff && bytes[3] === 0x9b
    && bytes[4] === 0x00 && bytes[5] === 0x01;
  return wellKnownNat64 || localNat64 ? [...bytes.slice(12, 16)] : null;
}

export function isPrivateNetworkAddress(raw: string): boolean {
  const parsed = canonicalIpAddress(raw);
  if (!parsed) return true;
  if (parsed.family === 4) return isPrivateIpv4Bytes([...parsed.bytes]);
  const bytes = parsed.bytes;
  const embeddedIpv4 = ipv4BytesEmbeddedInIpv6(bytes);
  if (embeddedIpv4) return isPrivateIpv4Bytes(embeddedIpv4);
  const unspecified = bytes.every((value) => value === 0);
  const loopback = bytes.slice(0, 15).every((value) => value === 0) && bytes[15] === 1;
  const uniqueLocal = (bytes[0] & 0xfe) === 0xfc;
  const linkLocal = bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80;
  const siteLocal = bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0xc0;
  const multicast = bytes[0] === 0xff;
  const documentation = bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8;
  const teredo = bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x00 && bytes[3] === 0x00;
  const sixToFour = bytes[0] === 0x20 && bytes[1] === 0x02;
  return unspecified || loopback || uniqueLocal || linkLocal || siteLocal || multicast || documentation || teredo || sixToFour;
}

export function validatePublicHttpUrlSyntax(rawUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new PublicHttpPolicyError("URL is invalid");
  }
  if (!["http:", "https:"].includes(url.protocol)) throw new PublicHttpPolicyError("URL protocol is not allowed");
  if (url.username || url.password) throw new PublicHttpPolicyError("URL credentials are not allowed");
  if ([...url.searchParams.keys()].some((key) => /(^|_)(api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password)($|_)/i.test(key))) {
    throw new PublicHttpPolicyError("URL query credential parameters are not allowed");
  }
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!hostname || hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local")) {
    throw new PublicHttpPolicyError("Local hostnames are not allowed");
  }
  if (hostname.endsWith(".internal") || hostname === "metadata.google" || hostname === "metadata.google.internal") {
    throw new PublicHttpPolicyError("Internal hostnames are not allowed");
  }
  const literalFamily = net.isIP(hostname);
  if (literalFamily !== 0 && isPrivateNetworkAddress(hostname)) {
    throw new PublicHttpPolicyError("URL resolves to a private or reserved network");
  }
  return url;
}

export async function resolvePublicHttpUrl(rawUrl: string, lookup: DnsLookup = dns.promises.lookup) {
  const url = validatePublicHttpUrlSyntax(rawUrl);
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const literalFamily = net.isIP(hostname);
  const addresses = literalFamily
    ? [{ address: hostname, family: literalFamily }]
    : await lookup(hostname, { all: true, verbatim: true });
  if (!addresses.length || addresses.some((entry) => isPrivateNetworkAddress(entry.address))) {
    throw new PublicHttpPolicyError("URL resolves to a private or reserved network");
  }
  return { url, addresses };
}

export async function secureGetText(args: {
  url: string;
  headers?: Record<string, string>;
  timeoutMs: number;
  maxRedirects?: number;
  maxBytes?: number;
  lookup?: DnsLookup;
  authorizeUrl?: (url: string) => Promise<PublicHttpAuthorizationDecision>;
  retryPolicy?: PublicHttpRetryPolicy;
  transport?: PublicHttpTransport;
}) {
  const maxRedirects = Math.max(0, Math.min(args.maxRedirects ?? 5, 8));
  const maxBytes = Math.max(1024, Math.min(args.maxBytes ?? 5_000_000, 10_000_000));
  const retryPolicy = args.retryPolicy ?? { maxAttempts: 1, retryableStatusCodes: [], terminalStatusCodes: [403] };
  const requestedAttempts = Number.isFinite(retryPolicy.maxAttempts)
    ? Math.floor(retryPolicy.maxAttempts)
    : 1;
  const maxAttempts = Math.max(1, Math.min(requestedAttempts, 5));
  const terminalStatusCodes = new Set([403, ...retryPolicy.terminalStatusCodes]);
  const retryableStatusCodes = new Set(retryPolicy.retryableStatusCodes.filter((status) => !terminalStatusCodes.has(status)));
  const transport: PublicHttpTransport = args.transport ?? (async (url, config) => {
    const response = await axios.get<unknown>(url, config);
    return {
      status: response.status,
      data: response.data,
      headers: response.headers as unknown as Record<string, unknown>,
    };
  });
  let current = args.url;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const resolved = await resolvePublicHttpUrl(current, args.lookup);
    if (args.authorizeUrl) {
      const authorization = await args.authorizeUrl(resolved.url.toString());
      if (!authorization.allowed) {
        const suffix = authorization.reason ? `: ${authorization.reason}` : "";
        throw new PublicHttpPolicyError(`URL access denied by robots policy${suffix}`);
      }
    }
    const pinned = resolved.addresses[0];
    const pinnedLookup = createPinnedLookup(pinned) as any;
    const config: AxiosRequestConfig = {
      timeout: args.timeoutMs,
      headers: args.headers,
      responseType: "text",
      maxRedirects: 0,
      maxContentLength: maxBytes,
      maxBodyLength: maxBytes,
      validateStatus: () => true,
      proxy: false,
      httpAgent: new http.Agent({ lookup: pinnedLookup }),
      httpsAgent: new https.Agent({ lookup: pinnedLookup }),
    };
    let response: Awaited<ReturnType<PublicHttpTransport>> | null = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        response = await transport(resolved.url.toString(), config);
      } catch (error) {
        if (attempt >= maxAttempts || !retryPolicy.retryNetworkErrors) throw error;
        continue;
      }
      if (terminalStatusCodes.has(response.status)) break;
      if (!retryableStatusCodes.has(response.status) || attempt >= maxAttempts) break;
    }
    if (!response) throw new PublicHttpPolicyError("HTTP request completed without a response");
    const location = response.headers.location;
    if (response.status >= 300 && response.status < 400 && location) {
      if (hop === maxRedirects) throw new PublicHttpPolicyError("Redirect limit exceeded");
      current = new URL(String(location), resolved.url).toString();
      continue;
    }
    const body = typeof response.data === "string" ? response.data : String(response.data ?? "");
    if (Buffer.byteLength(body, "utf8") > maxBytes) {
      throw new PublicHttpPolicyError("Response size limit exceeded");
    }
    return {
      requestedUrl: args.url,
      finalUrl: resolved.url.toString(),
      statusCode: response.status,
      body,
      contentType: String(response.headers["content-type"] ?? ""),
    };
  }
  throw new PublicHttpPolicyError("Redirect limit exceeded");
}

export async function secureGetBuffer(args: {
  url: string;
  headers?: Record<string, string>;
  timeoutMs: number;
  maxBytes?: number;
  lookup?: DnsLookup;
  signal?: AbortSignal;
  authorizeUrl?: (url: string) => Promise<PublicHttpAuthorizationDecision>;
  transport?: PublicHttpBinaryTransport;
}) {
  const maxBytes = Math.max(1024, Math.min(args.maxBytes ?? 5_000_000, 10_000_000));
  const resolved = await resolvePublicHttpUrl(args.url, args.lookup);
  if (args.authorizeUrl) {
    const authorization = await args.authorizeUrl(resolved.url.toString());
    if (!authorization.allowed) {
      const suffix = authorization.reason ? `: ${authorization.reason}` : "";
      throw new PublicHttpPolicyError(`URL access denied by robots policy${suffix}`);
    }
  }
  const pinned = resolved.addresses[0];
  const pinnedLookup = createPinnedLookup(pinned) as any;
  const config: AxiosRequestConfig = {
    timeout: args.timeoutMs,
    headers: args.headers,
    responseType: "arraybuffer",
    maxRedirects: 0,
    maxContentLength: maxBytes,
    maxBodyLength: maxBytes,
    validateStatus: () => true,
    proxy: false,
    signal: args.signal,
    httpAgent: new http.Agent({ lookup: pinnedLookup }),
    httpsAgent: new https.Agent({ lookup: pinnedLookup }),
  };
  const transport: PublicHttpBinaryTransport = args.transport ?? (async (url, requestConfig) => {
    const response = await axios.get<ArrayBuffer>(url, requestConfig);
    return {
      status: response.status,
      data: response.data,
      headers: response.headers as unknown as Record<string, unknown>,
    };
  });
  let response: Awaited<ReturnType<PublicHttpBinaryTransport>>;
  try {
    response = await transport(resolved.url.toString(), config);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/maxContentLength|maxBodyLength|response size|content length/i.test(message)) {
      throw new PublicHttpPolicyError("Response size limit exceeded");
    }
    throw error;
  }
  const declaredLength = Number(response.headers["content-length"]);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new PublicHttpPolicyError("Response size limit exceeded");
  }
  const body = Buffer.isBuffer(response.data)
    ? response.data
    : response.data instanceof ArrayBuffer
      ? Buffer.from(response.data)
      : ArrayBuffer.isView(response.data)
        ? Buffer.from(response.data.buffer, response.data.byteOffset, response.data.byteLength)
        : Buffer.from(String(response.data ?? ""), "utf8");
  if (body.byteLength > maxBytes) throw new PublicHttpPolicyError("Response size limit exceeded");
  return {
    requestedUrl: args.url,
    finalUrl: resolved.url.toString(),
    statusCode: response.status,
    body,
    headers: response.headers,
  };
}
