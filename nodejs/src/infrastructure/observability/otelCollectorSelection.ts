import crypto from "node:crypto";
import net from "node:net";
import {
  SpanKind,
  SpanStatusCode,
  context,
  isSpanContextValid,
  propagation,
  trace,
  type Span,
  type Tracer,
} from "@opentelemetry/api";
import type { NodeSDK as NodeSdkInstance } from "@opentelemetry/sdk-node";

export type OtelCollectorProfile = "disabled" | "otel-collector-tempo";
export type OtelTraceBackend = "none" | "grafana-tempo";
export type OtelExporterProtocol = "http/protobuf" | "http/json";
export type OtelTracesSampler =
  | "always_on"
  | "always_off"
  | "traceidratio"
  | "parentbased_always_on"
  | "parentbased_always_off"
  | "parentbased_traceidratio";

export type OtelSelectionErrorCode =
  | "INVALID_OTEL_COLLECTOR_PROFILE"
  | "INVALID_OTEL_TRACE_BACKEND"
  | "INVALID_OTEL_SERVICE_NAME"
  | "INVALID_OTEL_EXPORTER_PROTOCOL"
  | "INVALID_OTEL_EXPORTER_ENDPOINT"
  | "INSECURE_PRODUCTION_OTEL_ENDPOINT"
  | "INVALID_OTEL_SAMPLER"
  | "INVALID_OTEL_SAMPLER_ARG";

export class OtelCollectorSelectionError extends Error {
  readonly code: OtelSelectionErrorCode;

  constructor(code: OtelSelectionErrorCode, message: string) {
    super(message);
    this.name = "OtelCollectorSelectionError";
    this.code = code;
  }
}

export type ValidatedOtelCollectorSelection = {
  enabled: boolean;
  collectorProfile: OtelCollectorProfile;
  traceBackend: OtelTraceBackend;
  serviceName: string;
  baseEndpoint: string | null;
  tracesEndpoint: string | null;
  protocol: OtelExporterProtocol;
  sampler: OtelTracesSampler;
  samplerArg: number;
  selectionFingerprint: string;
};

export type TelemetryRuntimeStartReceipt = {
  enabled: boolean;
  registrationCount: number;
  selectionFingerprint: string;
  collectorProfile: OtelCollectorProfile;
  traceBackend: OtelTraceBackend;
  tracesEndpoint: string | null;
};

const ALLOWED_PROFILES = new Set<OtelCollectorProfile>(["disabled", "otel-collector-tempo"]);
const ALLOWED_BACKENDS = new Set<OtelTraceBackend>(["none", "grafana-tempo"]);
const ALLOWED_PROTOCOLS = new Set<OtelExporterProtocol>(["http/protobuf", "http/json"]);
const ALLOWED_SAMPLERS = new Set<OtelTracesSampler>([
  "always_on",
  "always_off",
  "traceidratio",
  "parentbased_always_on",
  "parentbased_always_off",
  "parentbased_traceidratio",
]);

const SENSITIVE_QUERY_KEY_RE = /(token|secret|signature|credential|password|api[_-]?key|access[_-]?key|auth)/i;
const DEPLOYMENT_PLACEHOLDER_RE = /(?:^|[^a-z0-9])replace[-_](?:me|with)(?:[^a-z0-9]|$)/i;
const SERVICE_NAME_RE = /^[a-z0-9][a-z0-9._-]{1,126}[a-z0-9]$/i;
const TELEMETRY_IGNORED_PATH_ROOTS = ["/health", "/metrics", "/api/health", "/api/metrics", "/ready", "/api/ready"];

export function isTelemetryIgnoredPath(rawUrl: string | undefined): boolean {
  const path = String(rawUrl || "").split("?", 1)[0];
  return TELEMETRY_IGNORED_PATH_ROOTS.some((root) => path === root || path.startsWith(`${root}/`));
}

function isDisabledFlag(raw: unknown): boolean {
  return ["1", "true", "yes", "on"].includes(String(raw ?? "").trim().toLowerCase());
}

function isLoopbackHost(hostname: string): boolean {
  const normalized = String(hostname || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (normalized === "localhost" || normalized.endsWith(".localhost")) return true; // 12f-allow: loopback hostname guard for OTLP endpoint check
  const family = net.isIP(normalized);
  if (family !== 4 && family !== 6) return false;
  const loopback = new net.BlockList();
  loopback.addSubnet("127.0.0.0", 8, "ipv4");
  loopback.addAddress("::1", "ipv6");
  loopback.addSubnet("::ffff:7f00:0", 104, "ipv6");
  return loopback.check(normalized, family === 4 ? "ipv4" : "ipv6");
}

function normalizeTracesUrl(parsed: URL, explicitTracesEndpoint: boolean): { baseEndpoint: string; tracesEndpoint: string } {
  const normalizedBase = `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
  if (explicitTracesEndpoint || normalizedBase.endsWith("/v1/traces")) {
    const baseWithoutPath = normalizedBase.endsWith("/v1/traces")
      ? normalizedBase.slice(0, -"/v1/traces".length) || parsed.origin
      : normalizedBase;
    return {
      baseEndpoint: baseWithoutPath,
      tracesEndpoint: explicitTracesEndpoint ? normalizedBase : `${baseWithoutPath}/v1/traces`,
    };
  }
  return {
    baseEndpoint: normalizedBase || parsed.origin,
    tracesEndpoint: `${normalizedBase || parsed.origin}/v1/traces`,
  };
}

export function validateOtelCollectorBackendSelection(
  envInput: Record<string, string | undefined> = process.env,
): ValidatedOtelCollectorSelection {
  const rawProfile = (String(envInput.OTEL_COLLECTOR_PROFILE ?? "").trim() || "otel-collector-tempo").toLowerCase();
  if (!ALLOWED_PROFILES.has(rawProfile as OtelCollectorProfile)) {
    throw new OtelCollectorSelectionError(
      "INVALID_OTEL_COLLECTOR_PROFILE",
      `Unsupported OTEL_COLLECTOR_PROFILE "${rawProfile}". Allowed: disabled, otel-collector-tempo.`,
    );
  }
  const collectorProfile = rawProfile as OtelCollectorProfile;

  const defaultBackend = collectorProfile === "disabled" ? "none" : "grafana-tempo";
  const rawBackend = (String(envInput.OTEL_TRACE_BACKEND ?? "").trim() || defaultBackend).toLowerCase();
  if (!ALLOWED_BACKENDS.has(rawBackend as OtelTraceBackend)) {
    throw new OtelCollectorSelectionError(
      "INVALID_OTEL_TRACE_BACKEND",
      `Unsupported OTEL_TRACE_BACKEND "${rawBackend}". Allowed: none, grafana-tempo.`,
    );
  }
  const traceBackend = rawBackend as OtelTraceBackend;

  if (collectorProfile === "otel-collector-tempo" && traceBackend === "none") {
    throw new OtelCollectorSelectionError(
      "INVALID_OTEL_TRACE_BACKEND",
      "OTEL_COLLECTOR_PROFILE=otel-collector-tempo requires OTEL_TRACE_BACKEND=grafana-tempo.",
    );
  }

  const serviceName = String(envInput.OTEL_SERVICE_NAME ?? "").trim() || "daily-ev-news-agent";
  if (!SERVICE_NAME_RE.test(serviceName)) {
    throw new OtelCollectorSelectionError(
      "INVALID_OTEL_SERVICE_NAME",
      "OTEL_SERVICE_NAME must be 3-128 alphanumeric/._- characters.",
    );
  }

  const rawProtocol = (String(envInput.OTEL_EXPORTER_OTLP_PROTOCOL ?? "").trim() || "http/protobuf").toLowerCase();
  if (!ALLOWED_PROTOCOLS.has(rawProtocol as OtelExporterProtocol)) {
    throw new OtelCollectorSelectionError(
      "INVALID_OTEL_EXPORTER_PROTOCOL",
      `Unsupported OTEL_EXPORTER_OTLP_PROTOCOL "${rawProtocol}". Allowed: http/protobuf, http/json.`,
    );
  }
  const protocol = rawProtocol as OtelExporterProtocol;

  const rawSampler = (String(envInput.OTEL_TRACES_SAMPLER ?? "").trim() || "parentbased_traceidratio").toLowerCase();
  if (!ALLOWED_SAMPLERS.has(rawSampler as OtelTracesSampler)) {
    throw new OtelCollectorSelectionError(
      "INVALID_OTEL_SAMPLER",
      `Unsupported OTEL_TRACES_SAMPLER "${rawSampler}".`,
    );
  }
  const sampler = rawSampler as OtelTracesSampler;

  const rawSamplerArg = String(envInput.OTEL_TRACES_SAMPLER_ARG ?? "").trim() || "0.25";
  const samplerArg = Number(rawSamplerArg);
  if (!Number.isFinite(samplerArg) || samplerArg < 0 || samplerArg > 1) {
    throw new OtelCollectorSelectionError(
      "INVALID_OTEL_SAMPLER_ARG",
      "OTEL_TRACES_SAMPLER_ARG must be a finite probability in [0, 1].",
    );
  }

  const sdkDisabled = isDisabledFlag(envInput.OTEL_SDK_DISABLED) || collectorProfile === "disabled";
  const explicitTracesRaw = String(envInput.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ?? "").trim();
  const baseRaw = String(envInput.OTEL_EXPORTER_OTLP_ENDPOINT ?? "").trim();
  const rawEndpoint = explicitTracesRaw || baseRaw;

  let baseEndpoint: string | null = null;
  let tracesEndpoint: string | null = null;

  if (rawEndpoint) {
    let parsed: URL;
    try {
      parsed = new URL(rawEndpoint);
    } catch {
      throw new OtelCollectorSelectionError(
        "INVALID_OTEL_EXPORTER_ENDPOINT",
        "OTEL_EXPORTER_OTLP_ENDPOINT must be a valid http(s) URL.",
      );
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new OtelCollectorSelectionError(
        "INVALID_OTEL_EXPORTER_ENDPOINT",
        "OTEL_EXPORTER_OTLP_ENDPOINT must use http: or https: protocol.",
      );
    }
    if (parsed.username || parsed.password || parsed.hash) {
      throw new OtelCollectorSelectionError(
        "INVALID_OTEL_EXPORTER_ENDPOINT",
        "OTEL_EXPORTER_OTLP_ENDPOINT must not embed credentials or URL fragments.",
      );
    }
    if ([...parsed.searchParams.keys()].some((key) => SENSITIVE_QUERY_KEY_RE.test(key)) || parsed.search) {
      throw new OtelCollectorSelectionError(
        "INVALID_OTEL_EXPORTER_ENDPOINT",
        "OTEL_EXPORTER_OTLP_ENDPOINT must not contain query parameters.",
      );
    }

    const nodeEnv = String(envInput.NODE_ENV ?? "").trim().toLowerCase();
    if (nodeEnv === "production" && !sdkDisabled) {
      if (isLoopbackHost(parsed.hostname) || parsed.protocol !== "https:" || DEPLOYMENT_PLACEHOLDER_RE.test(rawEndpoint)) {
        throw new OtelCollectorSelectionError(
          "INSECURE_PRODUCTION_OTEL_ENDPOINT",
          "Production OTEL_EXPORTER_OTLP_ENDPOINT requires a non-loopback non-placeholder https:// OpenTelemetry Collector endpoint.",
        );
      }
    }

    const normalized = normalizeTracesUrl(parsed, Boolean(explicitTracesRaw));
    baseEndpoint = normalized.baseEndpoint;
    tracesEndpoint = normalized.tracesEndpoint;
  }

  const enabled = !sdkDisabled && Boolean(tracesEndpoint);
  const fingerprintPayload = {
    enabled,
    collectorProfile,
    traceBackend,
    serviceName,
    tracesEndpoint,
    protocol,
    sampler,
    samplerArg,
  };
  const selectionFingerprint = crypto
    .createHash("sha256")
    .update(JSON.stringify(fingerprintPayload))
    .digest("hex");

  return {
    enabled,
    collectorProfile,
    traceBackend,
    serviceName,
    baseEndpoint,
    tracesEndpoint,
    protocol,
    sampler,
    samplerArg,
    selectionFingerprint,
  };
}

const SYNCED_OTEL_ENV_KEYS = [
  "OTEL_SDK_DISABLED",
  "OTEL_TRACES_SAMPLER",
  "OTEL_TRACES_SAMPLER_ARG",
  "OTEL_TRACES_EXPORTER",
  "OTEL_EXPORTER_OTLP_PROTOCOL",
  "OTEL_EXPORTER_OTLP_TRACES_PROTOCOL",
  "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
] as const;

type SyncedOtelEnvKey = (typeof SYNCED_OTEL_ENV_KEYS)[number];
type SavedOtelEnvSnapshot = Record<SyncedOtelEnvKey, string | undefined>;

let telemetrySdk: NodeSdkInstance | null = null;
let activeSelection: ValidatedOtelCollectorSelection | null = null;
let registrationCount = 0;
let savedOtelEnv: SavedOtelEnvSnapshot | null = null;

function snapshotOtelEnv(): SavedOtelEnvSnapshot {
  const snapshot = {} as SavedOtelEnvSnapshot;
  for (const key of SYNCED_OTEL_ENV_KEYS) {
    snapshot[key] = process.env[key];
  }
  return snapshot;
}

function restoreOtelEnv(snapshot: SavedOtelEnvSnapshot | null): void {
  if (!snapshot) return;
  for (const key of SYNCED_OTEL_ENV_KEYS) {
    const previous = snapshot[key];
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
}

function sanitizeSpanAttributeId(raw: unknown, maxLen = 180): string {
  return String(raw ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .trim()
    .slice(0, maxLen);
}

export async function startSelectedTelemetryRuntime(
  envInput: Record<string, string | undefined> = process.env,
): Promise<TelemetryRuntimeStartReceipt> {
  const selection = validateOtelCollectorBackendSelection(envInput);

  if (!selection.enabled || !selection.tracesEndpoint) {
    if (telemetrySdk) {
      await shutdownTelemetry();
    }
    return {
      enabled: false,
      registrationCount,
      selectionFingerprint: selection.selectionFingerprint,
      collectorProfile: selection.collectorProfile,
      traceBackend: selection.traceBackend,
      tracesEndpoint: null,
    };
  }

  if (telemetrySdk && activeSelection?.selectionFingerprint === selection.selectionFingerprint) {
    return {
      enabled: true,
      registrationCount,
      selectionFingerprint: selection.selectionFingerprint,
      collectorProfile: selection.collectorProfile,
      traceBackend: selection.traceBackend,
      tracesEndpoint: selection.tracesEndpoint,
    };
  }

  if (telemetrySdk) {
    await shutdownTelemetry();
  }

  const [autoInstrumentation, traceExporterModule, sdkModule] = await Promise.all([
    import("@opentelemetry/auto-instrumentations-node"),
    import("@opentelemetry/exporter-trace-otlp-http"),
    import("@opentelemetry/sdk-node"),
  ]);

  const jsonTraceExporter =
    selection.protocol === "http/json"
      ? new traceExporterModule.OTLPTraceExporter({
          url: selection.tracesEndpoint,
        })
      : undefined;

  // Synchronize validated OTel SDK env values so NodeSDK builds the matching protocol
  // (http/protobuf via sdk-node's built-in protobuf exporter or explicit http/json exporter)
  // and validated sampler, restoring prior process.env values on shutdown or startup error.
  if (savedOtelEnv === null) {
    savedOtelEnv = snapshotOtelEnv();
  }
  process.env.OTEL_SDK_DISABLED = "false";
  process.env.OTEL_TRACES_SAMPLER = selection.sampler;
  process.env.OTEL_TRACES_SAMPLER_ARG = String(selection.samplerArg);
  process.env.OTEL_TRACES_EXPORTER = "otlp";
  process.env.OTEL_EXPORTER_OTLP_PROTOCOL = selection.protocol;
  process.env.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL = selection.protocol;
  process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = selection.tracesEndpoint;

  try {
    const instance = new sdkModule.NodeSDK({
      serviceName: selection.serviceName,
      ...(jsonTraceExporter ? { traceExporter: jsonTraceExporter } : {}),
      // Restrict SDK signal export strictly to traces; Prometheus scrapes metrics and
      // stdout/DaemonSet ships logs, avoiding stray OTLP metrics/logs background exports.
      metricReaders: [],
      logRecordProcessors: [],
      instrumentations: [
        autoInstrumentation.getNodeAutoInstrumentations({
          "@opentelemetry/instrumentation-fs": { enabled: false },
          "@opentelemetry/instrumentation-dns": { enabled: false },
          "@opentelemetry/instrumentation-net": { enabled: false },
          // Prompts and model responses are governed content and must never enter traces.
          "@opentelemetry/instrumentation-openai": { enabled: false },
          "@opentelemetry/instrumentation-http": {
            ignoreIncomingRequestHook(request) {
              return isTelemetryIgnoredPath(request.url);
            },
          },
        }),
      ],
    });

    instance.start();
    telemetrySdk = instance;
    activeSelection = selection;
    registrationCount += 1;
  } catch (error) {
    const restoreEnv = savedOtelEnv;
    savedOtelEnv = null;
    restoreOtelEnv(restoreEnv);
    throw error;
  }

  return {
    enabled: true,
    registrationCount,
    selectionFingerprint: selection.selectionFingerprint,
    collectorProfile: selection.collectorProfile,
    traceBackend: selection.traceBackend,
    tracesEndpoint: selection.tracesEndpoint,
  };
}

export function isTelemetryEnabled(): boolean {
  return telemetrySdk !== null;
}

export function getTelemetryRuntimeStatus(): {
  enabled: boolean;
  registrationCount: number;
  selection: ValidatedOtelCollectorSelection | null;
} {
  return {
    enabled: telemetrySdk !== null,
    registrationCount,
    selection: activeSelection,
  };
}

export async function shutdownTelemetry(): Promise<void> {
  const sdk = telemetrySdk;
  const restoreEnv = savedOtelEnv;
  telemetrySdk = null;
  activeSelection = null;
  savedOtelEnv = null;
  try {
    if (sdk) {
      await sdk.shutdown();
    }
  } finally {
    if (sdk) {
      trace.disable();
      propagation.disable();
      context.disable();
    }
    restoreOtelEnv(restoreEnv);
  }
}

export async function resetTelemetryRuntimeForTest(): Promise<void> {
  await shutdownTelemetry();
  trace.disable();
  propagation.disable();
  context.disable();
  registrationCount = 0;
}

export function injectActiveTraceHeaders(baseHeaders: Record<string, string> = {}): Record<string, string> {
  const carrier: Record<string, string> = { ...baseHeaders };
  const activeSpan = trace.getActiveSpan();
  if (!activeSpan || !isSpanContextValid(activeSpan.spanContext())) {
    return carrier;
  }
  propagation.inject(context.active(), carrier);
  return carrier;
}

export type OutboxDispatchTraceInput = {
  eventId: string;
  topic: string;
  aggregateId: string;
  correlationId: string;
  provider: string;
  source?: string | null;
};

export async function withOutboxDispatchTrace<T>(
  input: OutboxDispatchTraceInput,
  operation: (ctx: { span: Span; traceHeaders: Record<string, string>; traceId: string | null; spanId: string | null }) => Promise<T>,
  tracing: Tracer = trace.getTracer("daily-ev-news-agent.outbox"),
): Promise<T> {
  const attributes: Record<string, string> = {
    "outbox.event_id": sanitizeSpanAttributeId(input.eventId),
    "outbox.topic": sanitizeSpanAttributeId(input.topic),
    "outbox.aggregate_id": sanitizeSpanAttributeId(input.aggregateId),
    "outbox.correlation_id": sanitizeSpanAttributeId(input.correlationId),
    "messaging.system": sanitizeSpanAttributeId(input.provider),
    "messaging.destination.name": sanitizeSpanAttributeId(input.topic),
  };
  if (input.source) {
    attributes["outbox.source"] = sanitizeSpanAttributeId(input.source);
  }

  return tracing.startActiveSpan(
    "outbox.dispatch",
    {
      kind: SpanKind.PRODUCER,
      attributes,
    },
    async (span) => {
      const spanCtx = span.spanContext();
      const valid = isSpanContextValid(spanCtx);
      const traceHeaders = injectActiveTraceHeaders();
      try {
        const result = await operation({
          span,
          traceHeaders,
          traceId: valid ? spanCtx.traceId : null,
          spanId: valid ? spanCtx.spanId : null,
        });
        span.setAttribute("outbox.status", "dispatched");
        return result;
      } catch (error) {
        span.setAttribute("outbox.status", "failed");
        span.setAttribute("error.type", error instanceof Error ? sanitizeSpanAttributeId(error.name, 80) : "Error");
        span.setStatus({ code: SpanStatusCode.ERROR });
        throw error;
      } finally {
        span.end();
      }
    },
  );
}

export type EditorialHarnessTraceInput = {
  taskId: string;
  taskVersion: number;
  correlationId: string;
  pipelineRunId?: string | null;
  provider: string;
};

export type EditorialHarnessSpanControl = {
  traceId: string | null;
  spanId: string | null;
  setLedgerId: (ledgerId: string) => void;
  setOutcomeStatus: (status: "completed" | "blocked" | "failed", errorCode?: string) => void;
};

export async function withEditorialHarnessTrace<T>(
  input: EditorialHarnessTraceInput,
  operation: (control: EditorialHarnessSpanControl) => Promise<T>,
  tracing: Tracer = trace.getTracer("daily-ev-news-agent.editorial-harness"),
): Promise<T> {
  const attributes: Record<string, string | number> = {
    "harness.task_id": sanitizeSpanAttributeId(input.taskId),
    "harness.task_version": Number.isInteger(input.taskVersion) ? input.taskVersion : 1,
    "harness.correlation_id": sanitizeSpanAttributeId(input.correlationId),
    "harness.provider": sanitizeSpanAttributeId(input.provider, 80),
  };
  if (input.pipelineRunId) {
    attributes["pipeline.run_id"] = sanitizeSpanAttributeId(input.pipelineRunId);
  }

  return tracing.startActiveSpan(
    "editorial_harness.recommend",
    {
      kind: SpanKind.INTERNAL,
      attributes,
    },
    async (span) => {
      const spanCtx = span.spanContext();
      const valid = isSpanContextValid(spanCtx);
      let recordedOutcome = false;

      const control: EditorialHarnessSpanControl = {
        traceId: valid ? spanCtx.traceId : null,
        spanId: valid ? spanCtx.spanId : null,
        setLedgerId(ledgerId: string) {
          const clean = sanitizeSpanAttributeId(ledgerId);
          if (clean) span.setAttribute("harness.ledger_id", clean);
        },
        setOutcomeStatus(status: "completed" | "blocked" | "failed", errorCode?: string) {
          recordedOutcome = true;
          span.setAttribute("harness.status", status);
          if (errorCode) {
            span.setAttribute("harness.error_code", sanitizeSpanAttributeId(errorCode, 120));
          }
          if (status !== "completed") {
            span.setStatus({ code: SpanStatusCode.ERROR });
          }
        },
      };

      try {
        const result = await operation(control);
        if (!recordedOutcome) {
          span.setAttribute("harness.status", "completed");
        }
        return result;
      } catch (error) {
        if (!recordedOutcome) {
          span.setAttribute("harness.status", "failed");
          span.setStatus({ code: SpanStatusCode.ERROR });
        }
        span.setAttribute("error.type", error instanceof Error ? sanitizeSpanAttributeId(error.name, 80) : "Error");
        throw error;
      } finally {
        span.end();
      }
    },
  );
}
