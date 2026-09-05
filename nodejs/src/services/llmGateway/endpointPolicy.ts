import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import type { AxiosRequestConfig } from "axios";
import {
  createPinnedLookup,
  canonicalIpAddress,
  ipv4BytesEmbeddedInIpv6,
  isPrivateNetworkAddress,
  type DnsLookup,
} from "../../infrastructure/http/publicHttpClient.js";

export type LlmEndpointKind = "local" | "huggingface";
export type HostedLlmProvider = "openai" | "anthropic" | "xai";

export type LlmEndpointAccess = {
  endpointUrl: string;
  mayUseServerCredential: boolean;
  trust: "configured" | "official" | "caller-public";
  pinnedAddress: { address: string; family: number } | null;
};

export class LlmEndpointPolicyError extends Error {
  readonly code = "llm_endpoint_policy_rejected";

  constructor(message: string) {
    super(message);
    this.name = "LlmEndpointPolicyError";
  }
}

export const LLM_HTTP_MAX_RESPONSE_BYTES = 2_000_000;

export const OFFICIAL_HOSTED_LLM_BASE_URLS: Readonly<Record<HostedLlmProvider, string>> = {
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com",
  xai: "https://api.x.ai/v1",
};

const HUGGING_FACE_CREDENTIAL_HOSTS = new Set([
  "router.huggingface.co",
]);

function parseEndpoint(raw: string, label = "LLM endpoint"): URL {
  let endpoint: URL;
  try {
    endpoint = new URL(String(raw || "").trim());
  } catch {
    throw new LlmEndpointPolicyError(`${label} URL is invalid`);
  }
  if (!endpoint.hostname) {
    throw new LlmEndpointPolicyError(`${label} hostname is required`);
  }
  if (endpoint.username || endpoint.password) {
    throw new LlmEndpointPolicyError(`${label} URL credentials are not allowed`);
  }
  if (endpoint.search || endpoint.hash) {
    throw new LlmEndpointPolicyError(`${label} query parameters and fragments are not allowed`);
  }
  return endpoint;
}

function normalizedPath(endpoint: URL): string {
  const path = endpoint.pathname.replace(/\/+$/, "");
  return path || "/";
}

function sameEndpoint(left: URL, right: URL): boolean {
  return left.origin === right.origin && normalizedPath(left) === normalizedPath(right);
}

function assertOfficialHostedOrigin(provider: HostedLlmProvider, endpoint: URL): void {
  const official = new URL(OFFICIAL_HOSTED_LLM_BASE_URLS[provider]);
  if (endpoint.protocol !== "https:" || (endpoint.port && endpoint.port !== "443")) {
    throw new LlmEndpointPolicyError(`${provider} endpoint must use standard-port HTTPS`);
  }
  if (endpoint.hostname.toLowerCase() !== official.hostname.toLowerCase()) {
    throw new LlmEndpointPolicyError(`${provider} endpoint must use its official provider origin`);
  }
}

/**
 * Hosted SDKs are deliberately limited to provider-owned origins. Custom
 * OpenAI-compatible runtimes belong to the local/Hugging Face strategies,
 * whose Axios transport applies DNS pinning and response/redirect bounds.
 */
export function authorizeHostedSdkEndpoint(args: {
  provider: HostedLlmProvider;
  requestedEndpointUrl?: string | null;
  configuredXaiBaseUrl?: string | null;
}): { endpointUrl: string; trust: "official" | "configured-official" } {
  const trustedRaw = args.provider === "xai"
    ? String(args.configuredXaiBaseUrl || OFFICIAL_HOSTED_LLM_BASE_URLS.xai).trim()
    : OFFICIAL_HOSTED_LLM_BASE_URLS[args.provider];
  const trusted = parseEndpoint(trustedRaw, `${args.provider} configured endpoint`);
  assertOfficialHostedOrigin(args.provider, trusted);

  const requestedRaw = String(args.requestedEndpointUrl || "").trim();
  if (requestedRaw) {
    const requested = parseEndpoint(requestedRaw, `${args.provider} requested endpoint`);
    assertOfficialHostedOrigin(args.provider, requested);
    if (!sameEndpoint(requested, trusted)) {
      throw new LlmEndpointPolicyError(`Caller-selected ${args.provider} endpoints are not supported`);
    }
  }

  return {
    endpointUrl: trusted.toString().replace(/\/$/, ""),
    trust: args.provider === "xai" ? "configured-official" : "official",
  };
}

function isRecognizedLocalPath(path: string): boolean {
  if (path === "/") return true;
  return /\/(?:v1|v1\/chat\/completions|api\/chat|api\/generate|api\/v1|api\/v1\/chat)$/i.test(path);
}

function isForbiddenMetadataDestination(endpoint: URL): boolean {
  const hostname = endpoint.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (["metadata", "metadata.google.internal", "metadata.google"].includes(hostname)) return true;
  if (hostname === "0.0.0.0" || hostname === "::") return true;
  if (hostname === "169.254.169.254" || hostname === "169.254.170.2") return true;
  if (hostname === "100.100.100.200" || hostname === "fd00:ec2::254") return true;
  return hostname.startsWith("169.254.") || hostname.startsWith("fe80:");
}

function matchesConfiguredEndpoint(
  endpoint: URL,
  configuredEndpointUrls: string[],
  kind: LlmEndpointKind,
): boolean {
  for (const rawConfigured of configuredEndpointUrls) {
    if (!String(rawConfigured || "").trim()) continue;
    let configured: URL;
    try {
      configured = parseEndpoint(rawConfigured, "Configured LLM endpoint");
    } catch {
      continue;
    }
    if (sameEndpoint(endpoint, configured)) return true;
    if (
      kind === "local"
      && endpoint.origin === configured.origin
      && normalizedPath(configured) === "/"
      && isRecognizedLocalPath(normalizedPath(endpoint))
    ) {
      return true;
    }
  }
  return false;
}

export function isOfficialHuggingFaceEndpoint(rawUrl: string): boolean {
  try {
    const endpoint = parseEndpoint(rawUrl, "Hugging Face endpoint");
    return endpoint.protocol === "https:"
      && (!endpoint.port || endpoint.port === "443")
      && HUGGING_FACE_CREDENTIAL_HOSTS.has(endpoint.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function isConfiguredLlmEndpoint(args: {
  kind: LlmEndpointKind;
  endpointUrl: string;
  configuredEndpointUrls: string[];
}): boolean {
  try {
    return matchesConfiguredEndpoint(
      parseEndpoint(args.endpointUrl),
      args.configuredEndpointUrls,
      args.kind,
    );
  } catch {
    return false;
  }
}

function assertAllowedProtocolAndPort(endpoint: URL, args: {
  kind: LlmEndpointKind;
  configured: boolean;
}) {
  if (args.kind === "huggingface") {
    if (endpoint.protocol !== "https:") {
      throw new LlmEndpointPolicyError("Hugging Face endpoints must use HTTPS");
    }
    if (endpoint.port && endpoint.port !== "443") {
      throw new LlmEndpointPolicyError("Hugging Face endpoints must use the standard HTTPS port");
    }
    return;
  }

  if (!args.configured && endpoint.protocol !== "https:") {
    throw new LlmEndpointPolicyError("Caller-selected local-provider endpoints must use HTTPS");
  }
  if (args.configured && endpoint.protocol !== "http:" && endpoint.protocol !== "https:") {
    throw new LlmEndpointPolicyError("Configured local-provider endpoints must use HTTP or HTTPS");
  }
  if (!args.configured && endpoint.port && endpoint.port !== "443") {
    throw new LlmEndpointPolicyError("Caller-selected local-provider endpoints must use the standard HTTPS port");
  }
}

async function resolveAddresses(endpoint: URL, lookup: DnsLookup) {
  const hostname = endpoint.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const literalFamily = net.isIP(hostname);
  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = literalFamily
      ? [{ address: hostname, family: literalFamily }]
      : await lookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new LlmEndpointPolicyError("LLM endpoint hostname did not resolve");
  }
  if (!addresses.length) {
    throw new LlmEndpointPolicyError("LLM endpoint hostname did not resolve");
  }
  return addresses;
}

function isForbiddenConfiguredLocalIpv4(parts: readonly number[]): boolean {
  if (parts.length !== 4) return true;
  const [a, b, c] = parts;
  return a === 0
    || (a === 169 && b === 254)
    || (a === 192 && b === 0 && [0, 2].includes(c))
    || (a === 198 && (b === 18 || b === 19))
    || (a === 198 && b === 51 && c === 100)
    || (a === 203 && b === 0 && c === 113)
    || a >= 224;
}

function isForbiddenConfiguredLocalAddress(rawAddress: string): boolean {
  const parsed = canonicalIpAddress(rawAddress);
  if (!parsed) return true;
  if (parsed.family === 4) return isForbiddenConfiguredLocalIpv4(parsed.bytes);
  const bytes = parsed.bytes;
  const embeddedIpv4 = ipv4BytesEmbeddedInIpv6(bytes);
  if (embeddedIpv4) return isForbiddenConfiguredLocalIpv4(embeddedIpv4);

  const unspecified = bytes.every((value) => value === 0);
  const linkLocal = bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80;
  const siteLocal = bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0xc0;
  const multicast = bytes[0] === 0xff;
  const documentation = bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8;
  const teredo = bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x00 && bytes[3] === 0x00;
  const sixToFour = bytes[0] === 0x20 && bytes[1] === 0x02;
  const awsMetadataIpv6 = bytes[0] === 0xfd && bytes[1] === 0x00
    && bytes[2] === 0x0e && bytes[3] === 0xc2
    && bytes.slice(4, 14).every((value) => value === 0)
    && bytes[14] === 0x02 && bytes[15] === 0x54;
  return unspecified || linkLocal || siteLocal || multicast || documentation || teredo || sixToFour || awsMetadataIpv6;
}

export async function authorizeLlmEndpoint(args: {
  kind: LlmEndpointKind;
  endpointUrl: string;
  configuredEndpointUrls?: string[];
  allowConfiguredPrivateNetwork?: boolean;
  lookup?: DnsLookup;
}): Promise<LlmEndpointAccess> {
  const endpoint = parseEndpoint(args.endpointUrl);
  const configured = matchesConfiguredEndpoint(
    endpoint,
    args.configuredEndpointUrls || [],
    args.kind,
  );
  const official = args.kind === "huggingface" && isOfficialHuggingFaceEndpoint(endpoint.toString());
  assertAllowedProtocolAndPort(endpoint, { kind: args.kind, configured });
  if (isForbiddenMetadataDestination(endpoint)) {
    throw new LlmEndpointPolicyError("Cloud metadata and link-local LLM destinations are not allowed");
  }

  const addresses = await resolveAddresses(endpoint, args.lookup || dns.promises.lookup);
  const pinned = addresses[0];

  if (configured && args.kind === "local" && args.allowConfiguredPrivateNetwork) {
    if (addresses.some((entry) => isForbiddenConfiguredLocalAddress(entry.address))) {
      throw new LlmEndpointPolicyError("Configured local LLM endpoint resolves to a forbidden reserved or metadata network");
    }
    return {
      endpointUrl: endpoint.toString(),
      mayUseServerCredential: true,
      trust: "configured",
      pinnedAddress: { address: pinned.address, family: pinned.family },
    };
  }
  if (addresses.some((entry) => isPrivateNetworkAddress(entry.address))) {
    throw new LlmEndpointPolicyError("LLM endpoint resolves to a private or reserved network");
  }
  return {
    endpointUrl: endpoint.toString(),
    mayUseServerCredential: configured || official,
    trust: configured ? "configured" : official ? "official" : "caller-public",
    pinnedAddress: { address: pinned.address, family: pinned.family },
  };
}

export function llmAxiosRequestConfig(args: {
  access: LlmEndpointAccess;
  timeoutMs: number;
  headers?: Record<string, string>;
}): AxiosRequestConfig {
  const pinnedLookup = args.access.pinnedAddress
    ? createPinnedLookup(args.access.pinnedAddress) as any
    : undefined;
  return {
    timeout: args.timeoutMs,
    ...(args.headers ? { headers: args.headers } : {}),
    maxRedirects: 0,
    maxContentLength: LLM_HTTP_MAX_RESPONSE_BYTES,
    maxBodyLength: LLM_HTTP_MAX_RESPONSE_BYTES,
    proxy: false,
    ...(pinnedLookup
      ? {
          httpAgent: new http.Agent({ lookup: pinnedLookup }),
          httpsAgent: new https.Agent({ lookup: pinnedLookup }),
        }
      : {}),
  };
}
