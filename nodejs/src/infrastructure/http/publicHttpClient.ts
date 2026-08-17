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

function isPrivateIpv4(address: string): boolean {
  const parts = address.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a, b] = parts;
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) || (a === 192 && b === 0 && parts[2] === 0) ||
    (a === 192 && b === 0 && parts[2] === 2) || (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && parts[2] === 100) || (a === 203 && b === 0 && parts[2] === 113) || a >= 224;
}

export function isPrivateNetworkAddress(raw: string): boolean {
  const address = raw.toLowerCase().split("%")[0];
  const family = net.isIP(address);
  if (family === 4) return isPrivateIpv4(address);
  if (family !== 6) return true;
  if (address === "::" || address === "::1") return true;
  if (/^(fc|fd)/.test(address) || /^fe[89ab]/.test(address)) return true;
  if (address.startsWith("ff") || address.startsWith("2001:db8:")) return true;
  const mapped = address.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)?.[1];
  return mapped ? isPrivateIpv4(mapped) : false;
}

export async function resolvePublicHttpUrl(rawUrl: string, lookup: DnsLookup = dns.promises.lookup) {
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
  const hostname = url.hostname.toLowerCase();
  if (!hostname || hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local")) {
    throw new PublicHttpPolicyError("Local hostnames are not allowed");
  }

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
