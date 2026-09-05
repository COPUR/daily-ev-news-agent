import axios, { type AxiosRequestConfig } from "axios";
import {
  PublicHttpPolicyError,
  secureGetText,
  type DnsLookup,
} from "../../infrastructure/http/publicHttpClient.js";
import {
  LlmEndpointPolicyError,
  authorizeHostedSdkEndpoint,
  authorizeLlmEndpoint,
  llmAxiosRequestConfig,
} from "../llmGateway/endpointPolicy.js";

export type OperationalHealthStatus = "ok" | "warn" | "fail" | "skip";

export type OperationalHealthCheck = {
  id: string;
  category: string;
  status: OperationalHealthStatus;
  configured?: boolean;
  latencyMs?: number;
  message: string;
  details?: unknown;
};

export type ExternalHealthProbeConfig = {
  llmProvider: string;
  userAgent: string;
  openAiApiKey?: string;
  xaiApiKey?: string;
  xaiBaseUrl: string;
  huggingFaceApiKey?: string;
  localLlmBaseUrl: string;
  localLlmApiKey?: string;
  ollamaBaseUrl: string;
  twitterBearerToken?: string;
  twitterPostHandle?: string;
};

type PublicTextGetter = typeof secureGetText;
type LocalJsonGetter = (
  url: string,
  config: AxiosRequestConfig,
) => Promise<{ status: number; data: unknown }>;

export type ExternalHealthProbeDependencies = {
  publicTextGetter?: PublicTextGetter;
  localJsonGetter?: LocalJsonGetter;
  lookup?: DnsLookup;
};

const HEALTH_PROBE_MAX_RESPONSE_BYTES = 512_000;

class ExternalProbeError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "ExternalProbeError";
  }
}
export class ExternalHealthProbeRateLimitError extends Error {
  readonly code = "external_probe_rate_limited";

  constructor() {
    super("External health probes are temporarily rate limited");
    this.name = "ExternalHealthProbeRateLimitError";
  }
}

export type CoordinatedProbeResult<T> = {
  value: T;
  source: "fresh" | "shared" | "cache";
};

export class ExternalHealthProbeCoordinator<T> {
  private cached: { expiresAt: number; value: T } | null = null;
  private inFlight: Promise<T> | null = null;
  private nextExecutionAt = 0;

  constructor(
    private readonly cacheTtlMs: number,
    private readonly retryCooldownMs: number,
    private readonly now: () => number = () => Date.now(),
  ) {}

  async run(execute: () => Promise<T>): Promise<CoordinatedProbeResult<T>> {
    const now = this.now();
    if (this.cached && this.cached.expiresAt > now) {
      return { value: this.cached.value, source: "cache" };
    }
    if (this.inFlight) {
      return { value: await this.inFlight, source: "shared" };
    }
    if (now < this.nextExecutionAt) {
      throw new ExternalHealthProbeRateLimitError();
    }

    this.nextExecutionAt = now + Math.max(1, this.retryCooldownMs);
    const execution = Promise.resolve().then(execute);
    this.inFlight = execution;
    try {
      const value = await execution;
      this.cached = {
        value,
        expiresAt: this.now() + Math.max(1, this.cacheTtlMs),
      };
      return { value, source: "fresh" };
    } finally {
      if (this.inFlight === execution) this.inFlight = null;
    }
  }
}

function safeUserAgent(raw: string): string {
  const value = String(raw || "DailyEVNewsAgentNode/1.0")
    .replace(/[^\x20-\x7e]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 180);
  return value || "DailyEVNewsAgentNode/1.0";
}

export function externalProbeErrorCode(error: unknown): string {
  if (error instanceof ExternalHealthProbeRateLimitError) return error.code;
  if (error instanceof LlmEndpointPolicyError) return "endpoint_policy_rejected";
  if (error instanceof PublicHttpPolicyError) return "public_egress_policy_rejected";
  if (error instanceof ExternalProbeError) return error.code;
  const code = String((error as { code?: unknown } | null)?.code || "").toUpperCase();
  if (["ECONNABORTED", "ETIMEDOUT", "ESOCKETTIMEDOUT"].includes(code)) return "endpoint_timeout";
  if (["ECONNREFUSED", "ECONNRESET", "ENETUNREACH", "EHOSTUNREACH", "ENOTFOUND"].includes(code)) {
    return "endpoint_unavailable";
  }
  return "probe_failed";
}

function parsedJsonBody(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new ExternalProbeError("invalid_json_response");
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    if (error instanceof ExternalProbeError) throw error;
    throw new ExternalProbeError("invalid_json_response");
  }
}

async function publicJson(args: {
  url: string;
  apiKey: string;
  timeoutMs: number;
  userAgent: string;
  getter: PublicTextGetter;
  lookup?: DnsLookup;
}): Promise<Record<string, unknown>> {
  const response = await args.getter({
    url: args.url,
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${args.apiKey}`,
      "User-Agent": safeUserAgent(args.userAgent),
    },
    timeoutMs: args.timeoutMs,
    maxRedirects: 0,
    maxBytes: HEALTH_PROBE_MAX_RESPONSE_BYTES,
    ...(args.lookup ? { lookup: args.lookup } : {}),
  });
  if (response.statusCode < 200 || response.statusCode >= 300) {
    throw new ExternalProbeError(`remote_http_${Math.floor(response.statusCode / 100)}xx`);
  }
  return parsedJsonBody(response.body);
}

function localProbeTargets(rawBaseUrl: string, mode: "openai" | "ollama"): string[] {
  const base = new URL(rawBaseUrl);
  const path = base.pathname.replace(/\/+$/, "");
  const lower = path.toLowerCase();
  const at = (pathname: string) => {
    const target = new URL(base.toString());
    target.pathname = pathname.replace(/\/+/g, "/");
    target.search = "";
    target.hash = "";
    if (target.origin !== base.origin) throw new ExternalProbeError("endpoint_origin_changed");
    return target.toString();
  };

  if (mode === "ollama") {
    if (lower.endsWith("/api/tags")) return [at(path)];
    if (lower.endsWith("/api/chat") || lower.endsWith("/api/generate")) {
      return [at(path.replace(/\/(?:chat|generate)$/i, "/tags"))];
    }
    const rootPath = lower.endsWith("/v1") ? path.slice(0, -3) : path;
    return [at(`${rootPath}/api/tags`)];
  }

  if (lower.endsWith("/models")) return [at(path)];
  if (lower.endsWith("/v1/chat/completions")) {
    return [at(path.replace(/\/chat\/completions$/i, "/models"))];
  }
  if (lower.endsWith("/api/chat") || lower.endsWith("/api/generate")) {
    return [at(path.replace(/\/(?:chat|generate)$/i, "/tags"))];
  }
  if (lower.endsWith("/v1")) return [at(`${path}/models`)];
  return [at(`${path}/v1/models`), at(`${path}/api/tags`)];
}

async function configuredLocalJson(args: {
  baseUrl: string;
  apiKey: string;
  mode: "openai" | "ollama";
  timeoutMs: number;
  getter: LocalJsonGetter;
  lookup?: DnsLookup;
}): Promise<{ data: Record<string, unknown>; protocol: "openai_compatible" | "ollama" }> {
  const access = await authorizeLlmEndpoint({
    kind: "local",
    endpointUrl: args.baseUrl,
    configuredEndpointUrls: [args.baseUrl],
    allowConfiguredPrivateNetwork: true,
    ...(args.lookup ? { lookup: args.lookup } : {}),
  });
  const headers: Record<string, string> = { Accept: "application/json" };
  if (args.apiKey && access.mayUseServerCredential) headers.Authorization = `Bearer ${args.apiKey}`;
  let lastCode = "probe_failed";

  for (const [index, target] of localProbeTargets(access.endpointUrl, args.mode).entries()) {
    try {
      const requestConfig = llmAxiosRequestConfig({ access, timeoutMs: args.timeoutMs, headers });
      requestConfig.maxContentLength = HEALTH_PROBE_MAX_RESPONSE_BYTES;
      requestConfig.maxBodyLength = HEALTH_PROBE_MAX_RESPONSE_BYTES;
      requestConfig.validateStatus = () => true;
      const response = await args.getter(target, requestConfig);
      if (response.status < 200 || response.status >= 300) {
        lastCode = `remote_http_${Math.floor(response.status / 100)}xx`;
        if (index === 0) continue;
        throw new ExternalProbeError(lastCode);
      }
      if (!response.data || typeof response.data !== "object" || Array.isArray(response.data)) {
        throw new ExternalProbeError("invalid_json_response");
      }
      return {
        data: response.data as Record<string, unknown>,
        protocol: target.includes("/api/tags") ? "ollama" : "openai_compatible",
      };
    } catch (error) {
      lastCode = externalProbeErrorCode(error);
      if (index === 0) continue;
      throw new ExternalProbeError(lastCode);
    }
  }
  throw new ExternalProbeError(lastCode);
}

async function timedExternalCheck(args: {
  id: string;
  active: boolean;
  successMessage: string;
  failureMessage: string;
  execute: () => Promise<Record<string, unknown>>;
}): Promise<OperationalHealthCheck> {
  const startedAt = Date.now();
  try {
    const details = await args.execute();
    return {
      id: args.id,
      category: args.id.startsWith("integration.") ? "integration" : "llm",
      status: "ok",
      configured: true,
      latencyMs: Date.now() - startedAt,
      message: args.successMessage,
      details,
    };
  } catch (error) {
    return {
      id: args.id,
      category: args.id.startsWith("integration.") ? "integration" : "llm",
      status: args.active ? "fail" : "warn",
      configured: true,
      latencyMs: Date.now() - startedAt,
      message: args.failureMessage,
      details: { errorCode: externalProbeErrorCode(error) },
    };
  }
}

function skippedProviderCheck(args: {
  id: string;
  configured: boolean;
  active: boolean;
  label: string;
}): OperationalHealthCheck {
  return {
    id: args.id,
    category: args.id.startsWith("integration.") ? "integration" : "llm",
    status: args.configured ? "skip" : args.active ? "fail" : "skip",
    configured: args.configured,
    message: args.configured
      ? `${args.label} configured; external probe not requested`
      : args.active
        ? `${args.label} configuration missing for active provider`
        : `${args.label} not configured (inactive provider)`,
  };
}

export function externalProbeSkippedChecks(config: ExternalHealthProbeConfig): OperationalHealthCheck[] {
  return [
    skippedProviderCheck({
      id: "llm.openai",
      configured: Boolean(config.openAiApiKey),
      active: config.llmProvider === "openai",
      label: "OpenAI",
    }),
    skippedProviderCheck({
      id: "llm.xai",
      configured: Boolean(config.xaiApiKey),
      active: config.llmProvider === "xai",
      label: "xAI",
    }),
    skippedProviderCheck({
      id: "llm.huggingface",
      configured: Boolean(config.huggingFaceApiKey),
      active: config.llmProvider === "huggingface",
      label: "Hugging Face",
    }),
    skippedProviderCheck({
      id: "llm.local",
      configured: Boolean(String(config.localLlmBaseUrl || "").trim()),
      active: config.llmProvider === "local",
      label: "Local LLM",
    }),
    skippedProviderCheck({
      id: "llm.ollama",
      configured: Boolean(String(config.ollamaBaseUrl || "").trim()),
      active: config.llmProvider === "ollama",
      label: "Ollama",
    }),
    skippedProviderCheck({
      id: "integration.x.read",
      configured: Boolean(config.twitterBearerToken),
      active: false,
      label: "X read API",
    }),
  ];
}

export async function runExternalHealthProbes(
  config: ExternalHealthProbeConfig,
  timeoutMs: number,
  dependencies: ExternalHealthProbeDependencies = {},
): Promise<OperationalHealthCheck[]> {
  const getter = dependencies.publicTextGetter || secureGetText;
  const localGetter = dependencies.localJsonGetter || (async (url, requestConfig) => {
    const response = await axios.get<unknown>(url, requestConfig);
    return { status: response.status, data: response.data };
  });
  const checks: OperationalHealthCheck[] = [];

  if (config.openAiApiKey) {
    checks.push(await timedExternalCheck({
      id: "llm.openai",
      active: config.llmProvider === "openai",
      successMessage: "OpenAI API reachable",
      failureMessage: "OpenAI probe failed",
      execute: async () => {
        const endpoint = authorizeHostedSdkEndpoint({ provider: "openai" });
        const data = await publicJson({
          url: `${endpoint.endpointUrl}/models`,
          apiKey: config.openAiApiKey || "",
          timeoutMs,
          userAgent: config.userAgent,
          getter,
          lookup: dependencies.lookup,
        });
        return { reachable: true, modelsCount: Array.isArray(data.data) ? data.data.length : null };
      },
    }));
  } else {
    checks.push(externalProbeSkippedChecks(config)[0]);
  }

  if (config.xaiApiKey) {
    checks.push(await timedExternalCheck({
      id: "llm.xai",
      active: config.llmProvider === "xai",
      successMessage: "xAI API reachable",
      failureMessage: "xAI probe failed",
      execute: async () => {
        const endpoint = authorizeHostedSdkEndpoint({
          provider: "xai",
          configuredXaiBaseUrl: config.xaiBaseUrl,
        });
        const data = await publicJson({
          url: `${endpoint.endpointUrl}/models`,
          apiKey: config.xaiApiKey || "",
          timeoutMs,
          userAgent: config.userAgent,
          getter,
          lookup: dependencies.lookup,
        });
        return { reachable: true, modelsCount: Array.isArray(data.data) ? data.data.length : null };
      },
    }));
  } else {
    checks.push(externalProbeSkippedChecks(config)[1]);
  }

  if (config.huggingFaceApiKey) {
    checks.push(await timedExternalCheck({
      id: "llm.huggingface",
      active: config.llmProvider === "huggingface",
      successMessage: "Hugging Face reachable and token valid",
      failureMessage: "Hugging Face probe failed",
      execute: async () => {
        await publicJson({
          url: "https://huggingface.co/api/whoami-v2",
          apiKey: config.huggingFaceApiKey || "",
          timeoutMs,
          userAgent: config.userAgent,
          getter,
          lookup: dependencies.lookup,
        });
        return { reachable: true };
      },
    }));
  } else {
    checks.push(externalProbeSkippedChecks(config)[2]);
  }

  const localBase = String(config.localLlmBaseUrl || "").trim();
  if (localBase) {
    checks.push(await timedExternalCheck({
      id: "llm.local",
      active: config.llmProvider === "local",
      successMessage: "Local LLM endpoint reachable",
      failureMessage: "Local LLM probe failed",
      execute: async () => {
        const response = await configuredLocalJson({
          baseUrl: localBase,
          apiKey: String(config.localLlmApiKey || ""),
          mode: "openai",
          timeoutMs,
          getter: localGetter,
          lookup: dependencies.lookup,
        });
        const records = response.protocol === "ollama" ? response.data.models : response.data.data;
        return {
          reachable: true,
          protocol: response.protocol,
          modelsCount: Array.isArray(records) ? records.length : null,
        };
      },
    }));
  } else {
    checks.push(externalProbeSkippedChecks(config)[3]);
  }

  const ollamaBase = String(config.ollamaBaseUrl || "").trim();
  if (ollamaBase) {
    checks.push(await timedExternalCheck({
      id: "llm.ollama",
      active: config.llmProvider === "ollama",
      successMessage: "Ollama reachable",
      failureMessage: "Ollama probe failed",
      execute: async () => {
        const response = await configuredLocalJson({
          baseUrl: ollamaBase,
          apiKey: "",
          mode: "ollama",
          timeoutMs,
          getter: localGetter,
          lookup: dependencies.lookup,
        });
        return {
          reachable: true,
          modelsCount: Array.isArray(response.data.models) ? response.data.models.length : null,
        };
      },
    }));
  } else {
    checks.push(externalProbeSkippedChecks(config)[4]);
  }

  if (config.twitterBearerToken) {
    checks.push(await timedExternalCheck({
      id: "integration.x.read",
      active: false,
      successMessage: "X read API reachable",
      failureMessage: "X read probe failed",
      execute: async () => {
        const configuredHandle = String(config.twitterPostHandle || "").replace(/^@/, "").trim();
        const handle = /^[A-Za-z0-9_]{1,15}$/.test(configuredHandle) ? configuredHandle : "XDevelopers";
        await publicJson({
          url: `https://api.x.com/2/users/by/username/${encodeURIComponent(handle)}`,
          apiKey: config.twitterBearerToken || "",
          timeoutMs,
          userAgent: config.userAgent,
          getter,
          lookup: dependencies.lookup,
        });
        return { reachable: true };
      },
    }));
  } else {
    checks.push(externalProbeSkippedChecks(config)[5]);
  }

  return checks;
}
