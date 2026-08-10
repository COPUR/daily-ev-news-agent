import type { NodeSDK as NodeSdkInstance } from "@opentelemetry/sdk-node";

let telemetrySdk: NodeSdkInstance | null = null;
const TELEMETRY_IGNORED_PATH_ROOTS = ["/health", "/metrics", "/api/health", "/api/metrics"];

export function isTelemetryIgnoredPath(rawUrl: string | undefined): boolean {
  const path = String(rawUrl || "").split("?", 1)[0];
  return TELEMETRY_IGNORED_PATH_ROOTS.some((root) => path === root || path.startsWith(`${root}/`));
}

function telemetryEndpointConfigured(): boolean {
  const endpoint = String(
    process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT
      || process.env.OTEL_EXPORTER_OTLP_ENDPOINT
      || "",
  ).trim();
  if (!endpoint) return false;
  try {
    const parsed = new URL(endpoint);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function telemetryDisabled(): boolean {
  return ["1", "true", "yes", "on"].includes(String(process.env.OTEL_SDK_DISABLED || "").trim().toLowerCase());
}

async function startTelemetry(): Promise<void> {
  if (telemetryDisabled() || !telemetryEndpointConfigured()) return;

  const [autoInstrumentation, traceExporter, sdk] = await Promise.all([
    import("@opentelemetry/auto-instrumentations-node"),
    import("@opentelemetry/exporter-trace-otlp-http"),
    import("@opentelemetry/sdk-node"),
  ]);
  telemetrySdk = new sdk.NodeSDK({
    traceExporter: new traceExporter.OTLPTraceExporter(),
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
  telemetrySdk.start();
}

await startTelemetry();

export function isTelemetryEnabled(): boolean {
  return telemetrySdk !== null;
}

export async function shutdownTelemetry(): Promise<void> {
  const sdk = telemetrySdk;
  telemetrySdk = null;
  if (sdk) await sdk.shutdown();
}
