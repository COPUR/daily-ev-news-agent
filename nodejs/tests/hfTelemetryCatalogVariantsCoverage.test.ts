import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ArticleRecord } from "../src/domain/persistence.js";

const ENV_SNAPSHOT: Record<string, string | undefined> = { ...process.env };
const ACTIVE_MOCKS = new Set<string>();

function registerMock(moduleId: string, factory: () => unknown) {
  ACTIVE_MOCKS.add(moduleId);
  vi.doMock(moduleId, factory);
}

function restoreEnvSnapshot() {
  for (const key of Object.keys(process.env)) {
    if (!(key in ENV_SNAPSHOT)) {
      delete process.env[key];
    }
  }
  for (const [key, value] of Object.entries(ENV_SNAPSHOT)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

beforeAll(() => {
  restoreEnvSnapshot();
});

beforeEach(() => {
  restoreEnvSnapshot();
  vi.resetModules();
  process.env.SKIP_DOTENV_LOAD = "true";
  process.env.NODE_ENV = "test";
});

afterEach(() => {
  vi.useRealTimers();
  for (const moduleId of ACTIVE_MOCKS) {
    vi.doUnmock(moduleId);
  }
  ACTIVE_MOCKS.clear();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  restoreEnvSnapshot();
});

afterAll(() => {
  vi.useRealTimers();
  for (const moduleId of ACTIVE_MOCKS) {
    vi.doUnmock(moduleId);
  }
  ACTIVE_MOCKS.clear();
  vi.resetModules();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  restoreEnvSnapshot();
});

describe("huggingface service coverage", () => {
  it("extracts generated text across all response shapes and normalizes errors", async () => {
    const { extractHuggingFaceGeneratedText } = await import("../src/services/huggingface.js");

    expect(extractHuggingFaceGeneratedText("direct string")).toBe("direct string");
    expect(extractHuggingFaceGeneratedText(["array string"])).toBe("array string");
    expect(extractHuggingFaceGeneratedText([{ generated_text: "array object" }])).toBe("array object");
    expect(extractHuggingFaceGeneratedText({ generated_text: "single object" })).toBe("single object");
    expect(extractHuggingFaceGeneratedText([123])).toBe("123");
    expect(extractHuggingFaceGeneratedText(null)).toBe("");

    expect(() => extractHuggingFaceGeneratedText({ error: "  plain error  " })).toThrow("plain error");
    expect(() => extractHuggingFaceGeneratedText({ error: { message: "msg error" } })).toThrow("msg error");
    expect(() => extractHuggingFaceGeneratedText({ error: { error: "nested error" } })).toThrow("nested error");
    expect(() => extractHuggingFaceGeneratedText({ error: { detail: "detail error" } })).toThrow("detail error");
    expect(() => extractHuggingFaceGeneratedText({ error: { code: 503 } })).toThrow('{"code":503}');
    expect(() => extractHuggingFaceGeneratedText({ error: 42 })).toThrow("42");
  });

  it("validates credentials, maxTokens, and prompt policy before calling endpoints", async () => {
    const authorizeLlmEndpoint = vi.fn(async () => ({
      endpointUrl: "https://router.huggingface.co",
      mayUseServerCredential: true,
      trust: "official" as const,
      pinnedAddress: null,
    }));
    registerMock("../src/services/llmGateway/endpointPolicy.js", () => ({
      authorizeLlmEndpoint,
      llmAxiosRequestConfig: vi.fn((args: { timeoutMs: number; headers?: Record<string, string> }) => ({
        timeout: args.timeoutMs,
        headers: args.headers,
      })),
    }));

    const { runHuggingFacePrompt } = await import("../src/services/huggingface.js");
    const { LlmPolicyViolationError } = await import("../src/services/llmGateway/policy.js");

    await expect(runHuggingFacePrompt({
      modelId: "meta-llama/test",
      prompt: "",
      timeoutMs: 1000,
    })).rejects.toBeInstanceOf(LlmPolicyViolationError);

    await expect(runHuggingFacePrompt({
      modelId: "meta-llama/test",
      prompt: "valid prompt",
      timeoutMs: 1000,
    })).rejects.toThrow("HUGGINGFACE_API_KEY is missing");

    await expect(runHuggingFacePrompt({
      apiKey: "caller-cred",
      modelId: "meta-llama/test",
      prompt: "valid prompt",
      timeoutMs: 1000,
      maxTokens: 0,
    })).rejects.toThrow(/maxTokens must be an integer/);

    await expect(runHuggingFacePrompt({
      apiKey: "caller-cred",
      modelId: "meta-llama/test",
      prompt: "valid prompt",
      timeoutMs: 1000,
      maxTokens: 999_999,
    })).rejects.toThrow(/maxTokens must be an integer/);
  });

  it("calls custom endpoint chat/text candidates, emits audit snapshots, and propagates policy or endpoint errors", async () => {
    const postMock = vi.fn();
    const isAxiosErrorMock = vi.fn((err: unknown) => Boolean((err as { isAxiosError?: boolean })?.isAxiosError));
    registerMock("axios", () => ({
      default: {
        post: postMock,
        get: vi.fn(),
        isAxiosError: isAxiosErrorMock,
      },
    }));

    const authorizeLlmEndpoint = vi.fn(async (args: { endpointUrl: string }) => ({
      endpointUrl: args.endpointUrl,
      mayUseServerCredential: false,
      trust: "caller-public" as const,
      pinnedAddress: null,
    }));
    registerMock("../src/services/llmGateway/endpointPolicy.js", () => ({
      authorizeLlmEndpoint,
      llmAxiosRequestConfig: vi.fn((args: { timeoutMs: number; headers?: Record<string, string> }) => ({
        timeout: args.timeoutMs,
        headers: args.headers,
      })),
    }));

    const { runHuggingFacePrompt } = await import("../src/services/huggingface.js");
    const { LlmPolicyViolationError } = await import("../src/services/llmGateway/policy.js");

    // 1. Direct /v1/chat/completions endpoint succeeds with auditSink
    postMock.mockResolvedValueOnce({
      data: { choices: [{ message: { content: "chat endpoint reply" } }] },
    });
    const audits: Array<Record<string, unknown>> = [];
    const out1 = await runHuggingFacePrompt({
      apiKey: "caller-cred",
      serverApiKey: "server-cred",
      configuredEndpointUrl: "https://hf-custom.example.com",
      endpointUrl: "https://hf-custom.example.com/v1/chat/completions/",
      modelId: "test-model",
      prompt: "Summarize EV news",
      timeoutMs: 2000,
      temperature: 0.4,
      topP: 0.9,
      topK: 30,
      minP: 0.05,
      maxTokens: 256,
      useCase: "unit.hf.chat",
      auditSink: (snapshot) => audits.push(snapshot as unknown as Record<string, unknown>),
    });
    expect(out1).toBe("chat endpoint reply");
    expect(postMock).toHaveBeenCalledWith(
      "https://hf-custom.example.com/v1/chat/completions",
      expect.objectContaining({ model: "test-model", top_p: 0.9, top_k: 30, min_p: 0.05 }),
      expect.any(Object),
    );
    expect(audits[0]).toMatchObject({
      provider: "huggingface_chat_endpoint",
      useCase: "unit.hf.chat",
      metadata: { endpointTrust: "caller-public", credentialSource: "caller" },
    });

    // 2. /v1 suffix chat returns empty choices -> falls back to text candidate
    postMock
      .mockResolvedValueOnce({ data: { choices: [] } })
      .mockResolvedValueOnce({ data: [{ generated_text: "text endpoint reply" }] });
    const out2 = await runHuggingFacePrompt({
      endpointUrl: "https://hf-custom.example.com/v1",
      modelId: "test-model",
      prompt: "Summarize EV news",
      timeoutMs: 2000,
      auditSink: (snapshot) => audits.push(snapshot as unknown as Record<string, unknown>),
    });
    expect(out2).toBe("text endpoint reply");
    expect(postMock).toHaveBeenNthCalledWith(
      2,
      "https://hf-custom.example.com/v1/chat/completions",
      expect.any(Object),
      expect.any(Object),
    );
    expect(postMock).toHaveBeenNthCalledWith(
      3,
      "https://hf-custom.example.com/v1",
      expect.objectContaining({ inputs: "Summarize EV news" }),
      expect.any(Object),
    );
    expect(audits[1]).toMatchObject({
      provider: "huggingface_text_endpoint",
      metadata: { credentialSource: "none" },
    });

    // 3. Response policy violation inside custom endpoint propagates immediately without falling back
    postMock.mockResolvedValueOnce({
      data: { choices: [{ message: { content: "Visit https://example.com/?api_key=leaked" } }] },
    });
    await expect(runHuggingFacePrompt({
      endpointUrl: "https://hf-custom.example.com",
      modelId: "test-model",
      prompt: "Summarize EV news",
      timeoutMs: 2000,
    })).rejects.toBeInstanceOf(LlmPolicyViolationError);

    // 4. Both chat & text candidates fail with AxiosError / Error / non-Error on non-official endpoint
    postMock
      .mockRejectedValueOnce(new Error("chat down"))
      .mockRejectedValueOnce({ isAxiosError: true, response: { data: { detail: "gateway bad" } }, message: "502" });
    await expect(runHuggingFacePrompt({
      endpointUrl: "https://hf-custom.example.com",
      modelId: "test-model",
      prompt: "Summarize EV news",
      timeoutMs: 2000,
    })).rejects.toThrow("gateway bad");

    postMock
      .mockRejectedValueOnce(new Error("chat down"))
      .mockRejectedValueOnce(new Error("text plain failure"));
    await expect(runHuggingFacePrompt({
      endpointUrl: "https://hf-custom.example.com",
      modelId: "test-model",
      prompt: "Summarize EV news",
      timeoutMs: 2000,
    })).rejects.toThrow("text plain failure");

    postMock
      .mockRejectedValueOnce(new Error("chat down"))
      .mockRejectedValueOnce("non-error failure");
    await expect(runHuggingFacePrompt({
      endpointUrl: "https://hf-custom.example.com",
      modelId: "test-model",
      prompt: "Summarize EV news",
      timeoutMs: 2000,
    })).rejects.toThrow("unknown Hugging Face endpoint error");
  });

  it("resolves live router provider and falls back to hf-inference endpoint", async () => {
    const postMock = vi.fn();
    const getMock = vi.fn();
    const isAxiosErrorMock = vi.fn((err: unknown) => Boolean((err as { isAxiosError?: boolean })?.isAxiosError));
    registerMock("axios", () => ({
      default: {
        post: postMock,
        get: getMock,
        isAxiosError: isAxiosErrorMock,
      },
    }));

    const authorizeLlmEndpoint = vi.fn(async () => ({
      endpointUrl: "https://router.huggingface.co",
      mayUseServerCredential: true,
      trust: "official" as const,
      pinnedAddress: null,
    }));
    registerMock("../src/services/llmGateway/endpointPolicy.js", () => ({
      authorizeLlmEndpoint,
      llmAxiosRequestConfig: vi.fn((args: { timeoutMs: number; headers?: Record<string, string> }) => ({
        timeout: args.timeoutMs,
        headers: args.headers,
      })),
    }));

    const { runHuggingFacePrompt } = await import("../src/services/huggingface.js");
    const { LlmPolicyViolationError } = await import("../src/services/llmGateway/policy.js");

    // 1. Official endpoint candidates fail -> falls through to live provider router
    postMock
      .mockRejectedValueOnce(new Error("direct chat unsupported"))
      .mockRejectedValueOnce(new Error("direct text unsupported"))
      .mockResolvedValueOnce({ data: { choices: [{ message: { content: "router reply" } }] } });
    getMock.mockResolvedValueOnce({
      data: {
        inferenceProviderMapping: {
          stale: { status: "staging" },
          "together": { status: "live" },
        },
      },
    });
    const audits: Array<Record<string, unknown>> = [];
    const out1 = await runHuggingFacePrompt({
      serverApiKey: "server-cred",
      endpointUrl: "https://router.huggingface.co",
      modelId: "org/model",
      prompt: "Hello router",
      timeoutMs: 1500,
      topP: 0.95,
      auditSink: (s) => audits.push(s as unknown as Record<string, unknown>),
    });
    expect(out1).toBe("router reply");
    expect(audits[0]).toMatchObject({
      provider: "huggingface_router:together",
      metadata: { credentialSource: "server" },
    });

    // 2. Live provider empty chat completion, AxiosError, LlmPolicyViolationError, non-Axios Error
    getMock.mockResolvedValueOnce({ data: { inferenceProviderMapping: { fireworks: { status: "live" } } } });
    postMock.mockResolvedValueOnce({ data: { choices: [{ message: { content: "   " } }] } });
    await expect(runHuggingFacePrompt({
      apiKey: "caller-cred",
      modelId: "org/model",
      prompt: "Hello",
      timeoutMs: 1500,
    })).rejects.toThrow("empty chat completion response");

    getMock.mockResolvedValueOnce({ data: { inferenceProviderMapping: { fireworks: { status: "live" } } } });
    postMock.mockRejectedValueOnce({ isAxiosError: true, response: { data: "rate limited" }, message: "429" });
    await expect(runHuggingFacePrompt({
      apiKey: "caller-cred",
      modelId: "org/model",
      prompt: "Hello",
      timeoutMs: 1500,
    })).rejects.toThrow("rate limited");

    getMock.mockResolvedValueOnce({ data: { inferenceProviderMapping: { fireworks: { status: "live" } } } });
    postMock.mockResolvedValueOnce({ data: { choices: [{ message: { content: "https://example.com/?token=bad" } }] } });
    await expect(runHuggingFacePrompt({
      apiKey: "caller-cred",
      modelId: "org/model",
      prompt: "Hello",
      timeoutMs: 1500,
    })).rejects.toBeInstanceOf(LlmPolicyViolationError);

    // 3. No live provider (get fails) -> falls back to hf-inference endpoint
    getMock.mockRejectedValueOnce(new Error("model info timeout"));
    postMock.mockResolvedValueOnce({ data: [{ generated_text: "hf-inference output" }] });
    const out2 = await runHuggingFacePrompt({
      apiKey: "caller-cred",
      modelId: "org/model",
      prompt: "Hello fallback",
      timeoutMs: 1500,
      topP: 0.8,
      topK: 10,
      minP: 0.1,
      auditSink: (s) => audits.push(s as unknown as Record<string, unknown>),
    });
    expect(out2).toBe("hf-inference output");
    expect(audits[1]).toMatchObject({ provider: "huggingface_fallback_inference" });

    // 4. Fallback inference errors (AxiosError, LlmPolicyViolationError, plain Error)
    getMock.mockResolvedValueOnce({ data: {} });
    postMock.mockRejectedValueOnce({ isAxiosError: true, message: "hf 503" });
    await expect(runHuggingFacePrompt({
      apiKey: "caller-cred",
      modelId: "org/model",
      prompt: "Hello fallback",
      timeoutMs: 1500,
    })).rejects.toThrow("hf 503");

    getMock.mockResolvedValueOnce({ data: {} });
    postMock.mockResolvedValueOnce({ data: "https://example.com/?password=oops" });
    await expect(runHuggingFacePrompt({
      apiKey: "caller-cred",
      modelId: "org/model",
      prompt: "Hello fallback",
      timeoutMs: 1500,
    })).rejects.toBeInstanceOf(LlmPolicyViolationError);

    getMock.mockResolvedValueOnce({ data: {} });
    postMock.mockRejectedValueOnce(new Error("raw inference boom"));
    await expect(runHuggingFacePrompt({
      apiKey: "caller-cred",
      modelId: "org/model",
      prompt: "Hello fallback",
      timeoutMs: 1500,
    })).rejects.toThrow("raw inference boom");
  });
});

describe("reliabilityCollector coverage", () => {
  it("handles edge cases for wiredTigerCacheUsageRatio and replicationLagSnapshot", async () => {
    const { replicationLagSnapshot, wiredTigerCacheUsageRatio } = await import(
      "../src/infrastructure/observability/reliabilityCollector.js"
    );

    expect(wiredTigerCacheUsageRatio({})).toBe(0);
    expect(wiredTigerCacheUsageRatio({
      wiredTiger: { cache: { "bytes currently in the cache": 2000, "maximum bytes configured": 1000 } },
    })).toBe(1);
    expect(wiredTigerCacheUsageRatio({
      wiredTiger: { cache: { "bytes currently in the cache": "bad", "maximum bytes configured": 0 } },
    })).toBe(0);

    expect(replicationLagSnapshot({})).toEqual({ lagSeconds: 0, secondaries: 0 });
    expect(replicationLagSnapshot({
      members: [
        { stateStr: "PRIMARY", optimeDate: "invalid-date" },
        { stateStr: "SECONDARY", optimeDate: "2026-08-22T12:00:00.000Z" },
      ],
    })).toEqual({ lagSeconds: 0, secondaries: 1 });
  });

  it("collects metrics, handles failures/recoveries, deduplicates concurrent refreshes, and manages poll timer", async () => {
    vi.useFakeTimers();

    const adminCommand = vi.fn();
    const mongooseMock: { connection: { db: { admin: () => { command: typeof adminCommand } } | null } } = {
      connection: {
        db: {
          admin: () => ({ command: adminCommand }),
        },
      },
    };
    registerMock("mongoose", () => ({ default: mongooseMock }));

    const countQuery = (value: number | Error) => ({
      maxTimeMS: vi.fn(async () => {
        if (value instanceof Error) throw value;
        return value;
      }),
    });
    const oldestQuery = (row: Record<string, unknown> | null) => ({
      sort: vi.fn(() => ({
        select: vi.fn(() => ({
          maxTimeMS: vi.fn(() => ({
            lean: vi.fn(async () => row),
          })),
        })),
      })),
    });

    let eventShouldFail = false;
    const EventOutboxModel = {
      countDocuments: vi.fn(() => countQuery(eventShouldFail ? Object.assign(new Error("db fail"), { code: 99 }) : 3)),
      findOne: vi.fn(() => oldestQuery({ createdAt: new Date(Date.now() - 12_000) })),
    };
    const EventDeadLetterModel = {
      countDocuments: vi.fn(() => countQuery(1)),
    };
    const CatalogOutboxEventModel = {
      countDocuments: vi.fn(() => countQuery(2)),
      findOne: vi.fn(() => oldestQuery(null)),
    };
    registerMock("../src/infrastructure/mongodb/models.js", () => ({
      EventOutboxModel,
      EventDeadLetterModel,
      CatalogOutboxEventModel,
    }));

    const loggerInfo = vi.fn();
    const loggerWarn = vi.fn();
    registerMock("../src/utils/logger.js", () => ({
      logger: { info: loggerInfo, warn: loggerWarn },
    }));

    const setDeadLetterTelemetry = vi.fn();
    const setMongoReplication = vi.fn();
    const setMongoWorkingSetUsage = vi.fn();
    const setOutboxTelemetry = vi.fn();
    const setReliabilityCollectorStatus = vi.fn();
    registerMock("../src/infrastructure/observability/reliabilityMetrics.js", () => ({
      setDeadLetterTelemetry,
      setMongoReplication,
      setMongoWorkingSetUsage,
      setOutboxTelemetry,
      setReliabilityCollectorStatus,
    }));

    const {
      refreshReliabilityMetrics,
      startReliabilityMetrics,
      stopReliabilityMetrics,
    } = await import("../src/infrastructure/observability/reliabilityCollector.js");

    // 1. All collectors fail on first pass (db null + model error)
    mongooseMock.connection.db = null;
    eventShouldFail = true;
    await refreshReliabilityMetrics();
    expect(setReliabilityCollectorStatus).toHaveBeenCalledWith("mongodb_working_set", false);
    expect(setReliabilityCollectorStatus).toHaveBeenCalledWith("mongodb_replication", false);
    expect(setReliabilityCollectorStatus).toHaveBeenCalledWith("delivery", false);
    expect(loggerWarn).toHaveBeenCalledTimes(3);

    // 2. Repeated failure does not log duplicate warnings; standalone + wiredTiger missing metrics
    mongooseMock.connection.db = { admin: () => ({ command: adminCommand }) };
    adminCommand.mockImplementation(async (cmd: Record<string, unknown>) => {
      if ("serverStatus" in cmd) return { wiredTiger: { cache: { "maximum bytes configured": 0 } } };
      if ("hello" in cmd) return { msg: "isdbgrid" };
      return {};
    });
    await refreshReliabilityMetrics();
    expect(loggerWarn).toHaveBeenCalledTimes(3);

    // 3. Recovery: standalone hello (no setName), valid wiredTiger, valid delivery
    eventShouldFail = false;
    adminCommand.mockImplementation(async (cmd: Record<string, unknown>) => {
      if ("serverStatus" in cmd) {
        return { wiredTiger: { cache: { "bytes currently in the cache": 500, "maximum bytes configured": 1000 } } };
      }
      if ("hello" in cmd) return {};
      return {};
    });
    await refreshReliabilityMetrics();
    expect(setMongoWorkingSetUsage).toHaveBeenCalledWith(0.5);
    expect(setMongoReplication).toHaveBeenCalledWith({ lagSeconds: 0, secondaries: 0 });
    expect(setOutboxTelemetry).toHaveBeenCalledTimes(3);
    expect(setDeadLetterTelemetry).toHaveBeenCalledTimes(1);
    expect(loggerInfo).toHaveBeenCalledTimes(3);

    // 4. Replica set path + concurrent refresh guard
    let resolveStatus!: (v: unknown) => void;
    adminCommand.mockImplementation(async (cmd: Record<string, unknown>) => {
      if ("serverStatus" in cmd) {
        return new Promise((resolve) => { resolveStatus = resolve; });
      }
      if ("hello" in cmd) return { setName: "rs0" };
      if ("replSetGetStatus" in cmd) {
        return {
          members: [
            { stateStr: "PRIMARY", optimeDate: new Date("2026-08-22T12:00:10.000Z") },
            { stateStr: "SECONDARY", optimeDate: new Date("2026-08-22T12:00:05.000Z") },
          ],
        };
      }
      return {};
    });
    const first = refreshReliabilityMetrics();
    const second = refreshReliabilityMetrics();
    resolveStatus({ wiredTiger: { cache: { "bytes currently in the cache": 250, "maximum bytes configured": 1000 } } });
    await Promise.all([first, second]);
    expect(setMongoReplication).toHaveBeenLastCalledWith({ lagSeconds: 5, secondaries: 1 });

    // 5. Start/stop interval lifecycle (reset serverStatus to resolve immediately)
    adminCommand.mockImplementation(async (cmd: Record<string, unknown>) => {
      if ("serverStatus" in cmd) {
        return { wiredTiger: { cache: { "bytes currently in the cache": 250, "maximum bytes configured": 1000 } } };
      }
      if ("hello" in cmd) return { setName: "rs0" };
      if ("replSetGetStatus" in cmd) return { members: [] };
      return {};
    });
    await startReliabilityMetrics();
    await startReliabilityMetrics(); // idempotent when timer active
    const callsBeforeTick = setDeadLetterTelemetry.mock.calls.length;
    await vi.advanceTimersByTimeAsync(35_000);
    expect(setDeadLetterTelemetry.mock.calls.length).toBeGreaterThan(callsBeforeTick);
    stopReliabilityMetrics();
    stopReliabilityMetrics(); // idempotent when timer null
  });
});

describe("catalog projectionAdapters coverage", () => {
  const sampleProduct = {
    id: "prod-1",
    vendorCode: "VEND",
    sku: "SKU-1",
    categoryCode: "CHARGER",
    name: "Wallbox",
    description: "Fast AC",
    priceCents: 49900,
    version: 3,
    inventory: [{ warehouse: "IST", quantity: 5 }],
    updatedAt: "2026-09-01T00:00:00.000Z",
  };

  it("returns null projection and cache when neither Redis nor Elasticsearch is configured", async () => {
    process.env.CATALOG_REDIS_SENTINEL_NODES_CSV = "";
    delete process.env.CATALOG_REDIS_URL;
    delete process.env.CATALOG_ELASTICSEARCH_NODE;

    const { createCatalogProjectionRuntime } = await import("../src/services/catalog/projectionAdapters.js");
    expect(createCatalogProjectionRuntime()).toEqual({ projection: null, cache: null });
  });

  it("exercises Redis direct URL cache/projection lifecycle and Elasticsearch indexing", async () => {
    process.env.CATALOG_REDIS_SENTINEL_NODES_CSV = "";
    process.env.CATALOG_REDIS_URL = "redis://127.0.0.1:6379";
    process.env.CATALOG_REDIS_KEY_PREFIX = "cat:test";
    process.env.CATALOG_REDIS_CACHE_TTL_SECONDS = "120";
    process.env.CATALOG_ELASTICSEARCH_NODE = "http://127.0.0.1:9200";
    process.env.CATALOG_ELASTICSEARCH_INDEX = "catalog-test-idx";

    const listeners = new Map<string, (err: unknown) => void>();
    let releaseConnect!: () => void;
    const connectPromise = new Promise<void>((resolve) => { releaseConnect = resolve; });

    const redisClientMock = {
      isOpen: false,
      isReady: false,
      connect: vi.fn(async () => {
        await connectPromise;
        redisClientMock.isOpen = true;
        redisClientMock.isReady = true;
      }),
      get: vi.fn(),
      set: vi.fn(async () => "OK"),
      del: vi.fn(async () => 1),
      quit: vi.fn(async () => "OK"),
      on: vi.fn((event: string, cb: (err: unknown) => void) => {
        listeners.set(event, cb);
      }),
    };
    const esIndexMock = vi.fn(async () => ({ result: "created" }));
    const esCloseMock = vi.fn(async () => undefined);
    const loggerWarn = vi.fn();

    registerMock("redis", () => ({
      createClient: vi.fn((opts: { socket?: { reconnectStrategy?: (retries: number) => number } }) => {
        // Exercise reconnectStrategy callback
        expect(opts.socket?.reconnectStrategy?.(2)).toBe(200);
        return redisClientMock;
      }),
      createSentinel: vi.fn(),
    }));
    registerMock("@elastic/elasticsearch", () => ({
      Client: class {
        index = esIndexMock;
        close = esCloseMock;
      },
    }));
    registerMock("../src/services/catalog/observability.js", () => ({
      catalogLogger: { warn: loggerWarn },
    }));

    const { createCatalogProjectionRuntime } = await import("../src/services/catalog/projectionAdapters.js");
    const runtime = createCatalogProjectionRuntime();
    expect(runtime.cache).toBeTruthy();
    expect(runtime.projection).toBeTruthy();

    // Error event listener logs both Error and non-Error values
    listeners.get("error")?.(new Error("redis socket reset"));
    listeners.get("error")?.("raw redis string error");
    expect(loggerWarn).toHaveBeenCalledTimes(2);

    // Concurrent getProduct calls coalesce via this.connecting
    redisClientMock.get.mockResolvedValueOnce(null).mockResolvedValueOnce(JSON.stringify(sampleProduct));
    const p1 = runtime.cache!.getProduct("prod-1");
    const p2 = runtime.cache!.getProduct("prod-1");
    releaseConnect();
    expect(await p1).toBeNull();
    expect(await p2).toEqual(sampleProduct);
    expect(redisClientMock.connect).toHaveBeenCalledTimes(1);

    // Corrupted JSON & shape mismatch evict stale cache entries
    redisClientMock.get.mockResolvedValueOnce("{bad-json");
    expect(await runtime.cache!.getProduct("prod-1")).toBeNull();
    expect(redisClientMock.del).toHaveBeenCalledWith("cat:test:product:prod-1");

    redisClientMock.get.mockResolvedValueOnce(JSON.stringify({ id: "other", version: 1, inventory: [] }));
    expect(await runtime.cache!.getProduct("prod-1")).toBeNull();

    // cacheProduct & composite projectProduct (Redis del + ES index)
    await runtime.cache!.cacheProduct(sampleProduct);
    expect(redisClientMock.set).toHaveBeenCalledWith(
      "cat:test:product:prod-1",
      JSON.stringify(sampleProduct),
      { EX: 120 },
    );

    await runtime.projection!.projectProduct(sampleProduct);
    expect(esIndexMock).toHaveBeenCalledWith(expect.objectContaining({
      index: "catalog-test-idx",
      id: "prod-1",
      version: 3,
      version_type: "external_gte",
    }));

    // isOpen && !isReady throws
    redisClientMock.isReady = false;
    redisClientMock.isOpen = true;
    await expect(runtime.cache!.getProduct("prod-1")).rejects.toThrow("Redis connection is not ready.");

    // close closes both Redis and ES
    await runtime.projection!.close();
    expect(redisClientMock.quit).toHaveBeenCalledOnce();
    expect(esCloseMock).toHaveBeenCalledOnce();
  });

  it("uses Redis Sentinel when sentinel nodes are configured and skips quit when closed", async () => {
    process.env.CATALOG_REDIS_SENTINEL_NODES_CSV = "redis-0.example.internal:26379,redis-1.example.internal:26379";
    process.env.CATALOG_REDIS_SENTINEL_MASTER_NAME = "evmaster";
    delete process.env.CATALOG_ELASTICSEARCH_NODE;

    const sentinelMock = {
      isOpen: true,
      isReady: true,
      connect: vi.fn(async () => undefined),
      get: vi.fn(async () => null),
      set: vi.fn(async () => "OK"),
      del: vi.fn(async () => 1),
      close: vi.fn(async () => undefined),
      on: vi.fn(),
    };
    const createSentinelMock = vi.fn(() => sentinelMock);
    registerMock("redis", () => ({
      createClient: vi.fn(),
      createSentinel: createSentinelMock,
    }));

    const { createCatalogProjectionRuntime } = await import("../src/services/catalog/projectionAdapters.js");
    const runtime = createCatalogProjectionRuntime();
    expect(createSentinelMock).toHaveBeenCalledWith(expect.objectContaining({
      name: "evmaster",
      sentinelRootNodes: [
        { host: "redis-0.example.internal", port: 26379 },
        { host: "redis-1.example.internal", port: 26379 },
      ],
    }));

    await runtime.projection!.close();
    expect(sentinelMock.close).toHaveBeenCalledOnce();

    sentinelMock.isOpen = false;
    await runtime.projection!.close();
    expect(sentinelMock.close).toHaveBeenCalledOnce();
  });
});

describe("articleVariants service coverage", () => {
  const baseArticle = {
    id: 101,
    sourceId: 1,
    rawItemId: null,
    title: "EV battery thermal upgrade",
    url: "https://example.com/news/ev-battery",
    normalizedUrl: "https://example.com/news/ev-battery",
    canonicalDomain: "example.com",
    publishedAt: new Date("2026-08-20T00:00:00.000Z"),
    author: null,
    summary: "Summary text",
    fullText: "A".repeat(6500),
    language: "en",
    tagsJson: "[]",
    entitiesJson: "{}",
    topic: "EV",
    sentiment: null,
    simhashValue: null,
    contentFingerprint: null,
    embedding: null,
    status: "new",
    clusterId: null,
    relevanceScore: null,
    extractedFactsJson: "{}",
    extractedFacts: { capacity_kwh: 82 },
    entities: { brands: ["EVCo"] },
    createdAt: new Date("2026-08-20T00:00:00.000Z"),
    updatedAt: new Date("2026-08-20T00:00:00.000Z"),
  } as unknown as ArticleRecord;

  function validTurkishPayload(title = "Termal Yonetim Notu") {
    return JSON.stringify({
      title,
      summary: [
        "- Batarya termal yonetimi 82 kWh pakette yenilendi.",
        "- Yazilim guncellemesi sarj egrisini optimize ediyor.",
        "- Isil dengeleme hizli sarj kararlılıgını destekliyor.",
        "- Filo operasyonlarında verimlilik artısı bekleniyor.",
        "Neden önemli? Sistem entegrasyonu maliyeti belirler. Yazılım katmanı saha performansını doğrudan etkiler.",
        "Kaynak: https://example.com/news/ev-battery",
      ].join("\n"),
    });
  }

  it("throws ArticleVariantError when no LLM provider is configured", async () => {
    process.env.LLM_PROVIDER = "none";
    process.env.LOCAL_LLM_BASE_URL = "";
    process.env.OLLAMA_BASE_URL = "";
    delete process.env.OPENAI_API_KEY;
    delete process.env.XAI_API_KEY;
    delete process.env.HUGGINGFACE_API_KEY;

    const { ArticleVariantError, generateArticleVariant } = await import("../src/services/articleVariants.js");
    await expect(generateArticleVariant({
      article: baseArticle,
      sourceLanguage: "en",
      targetLanguage: "en",
      tone: "concise",
      contextLevel: "ev",
    })).rejects.toBeInstanceOf(ArticleVariantError);
  });

  it("handles non-Turkish variants, JSON fence/brace cleanup, retry on invalid JSON, and provider branches", async () => {
    process.env.LLM_PROVIDER = "openai";
    process.env.OPENAI_MODEL = "gpt-4o-mini";
    process.env.OPENAI_API_KEY = "openai-test-cred";
    process.env.LOCAL_LLM_BASE_URL = "";

    const runPromptMock = vi.fn()
      // 1st attempt: invalid JSON -> triggers parseWithRetry
      .mockResolvedValueOnce({
        provider: "openai",
        model: "gpt-4o-mini",
        endpointUrl: "https://api.openai.com/v1",
        content: "Not json at all",
        policyAudit: { decision: "allow", phase: "initial" },
      })
      // 2nd attempt (retry): fenced JSON embedded in prose
      .mockResolvedValueOnce({
        provider: "openai",
        model: "gpt-4o-mini",
        endpointUrl: "https://api.openai.com/v1",
        content: "Here you go:\n```json\n{\"title\":\"Battery Upgrade\",\"summary\":\"Thermal architecture updated.\"}\n```",
        policyAudit: { decision: "allow", phase: "retry" },
      });
    const runChatMock = vi.fn();

    registerMock("../src/services/llmGateway/index.js", () => ({
      llmGatewayService: { runPrompt: runPromptMock, runChat: runChatMock },
    }));

    const { generateArticleVariant } = await import("../src/services/articleVariants.js");
    const result = await generateArticleVariant({
      article: baseArticle,
      sourceLanguage: "en",
      targetLanguage: "en",
      tone: "analytical",
      contextLevel: "ev,battery",
    });

    expect(result.provider).toBe("openai");
    expect(result.output).toEqual({
      title: "Battery Upgrade",
      summary: "Thermal architecture updated.",
    });
    expect(result.response.policy_audits).toHaveLength(2);
    expect(runPromptMock).toHaveBeenCalledTimes(2);
  });

  it("exercises huggingface->openai fallback, xai, and ollama provider configurations", async () => {
    process.env.LLM_PROVIDER = "huggingface";
    process.env.HUGGINGFACE_MODEL_ID = "org/hf-model";
    process.env.HUGGINGFACE_ENDPOINT_URL = "https://hf.example.com";
    process.env.OPENAI_API_KEY = "openai-fallback-cred";
    process.env.LOCAL_LLM_BASE_URL = "";

    const runPromptMock = vi.fn()
      // huggingface fails
      .mockRejectedValueOnce(new Error("hf unavailable"))
      // openai fallback succeeds with prose around JSON
      .mockResolvedValueOnce({
        provider: "openai",
        model: "gpt-4o-mini",
        endpointUrl: "https://api.openai.com/v1",
        content: "Result: {\"title\":\"EV Digest\",\"summary\":\"Fallback summary.\"} done",
      });
    registerMock("../src/services/llmGateway/index.js", () => ({
      llmGatewayService: { runPrompt: runPromptMock, runChat: vi.fn() },
    }));

    const mod1 = await import("../src/services/articleVariants.js");
    const res1 = await mod1.generateArticleVariant({
      article: baseArticle,
      sourceLanguage: "en",
      targetLanguage: "de",
      tone: "neutral",
      contextLevel: "ev",
    });
    expect(res1.provider).toBe("openai");
    expect(runPromptMock).toHaveBeenNthCalledWith(1, expect.objectContaining({
      provider: "huggingface",
      maxTokens: 800,
      endpointUrl: "https://hf.example.com",
    }));

    // Test xai and ollama branches
    vi.resetModules();
    process.env.LLM_PROVIDER = "xai";
    process.env.XAI_MODEL = "grok-test";
    const xaiPrompt = vi.fn().mockResolvedValueOnce({
      provider: "xai",
      model: "grok-test",
      endpointUrl: "https://api.x.ai/v1",
      content: JSON.stringify({ title: "XAI Title", summary: "XAI Summary" }),
    });
    registerMock("../src/services/llmGateway/index.js", () => ({
      llmGatewayService: { runPrompt: xaiPrompt, runChat: vi.fn() },
    }));
    const mod2 = await import("../src/services/articleVariants.js");
    const res2 = await mod2.generateArticleVariant({
      article: baseArticle,
      sourceLanguage: "en",
      targetLanguage: "en",
      tone: "playful",
      contextLevel: "ev",
    });
    expect(res2.provider).toBe("xai");
    expect(res2.request.model).toBe("grok-test");

    vi.resetModules();
    process.env.LLM_PROVIDER = "ollama";
    process.env.OLLAMA_MODEL = "qwen-test";
    const ollamaPrompt = vi.fn()
      .mockResolvedValueOnce({ provider: "ollama", model: "qwen-test", endpointUrl: null, content: "{bad" })
      .mockResolvedValueOnce({ provider: "ollama", model: "qwen-test", endpointUrl: null, content: "{\"title\":\"\",\"summary\":\"x\"}" });
    registerMock("../src/services/llmGateway/index.js", () => ({
      llmGatewayService: { runPrompt: ollamaPrompt, runChat: vi.fn() },
    }));
    const mod3 = await import("../src/services/articleVariants.js");
    await expect(mod3.generateArticleVariant({
      article: baseArticle,
      sourceLanguage: "en",
      targetLanguage: "en",
      tone: "playful",
      contextLevel: "ev",
    })).rejects.toThrow(/did not return valid JSON/);
    expect(ollamaPrompt).toHaveBeenCalledWith(expect.objectContaining({
      provider: "ollama",
      format: "json",
      thinking: false,
    }));
  });

  it("runs local_llm 3rd repair pass for Turkish target and handles non-Error rejections", async () => {
    process.env.LLM_PROVIDER = "none";
    process.env.LOCAL_LLM_BASE_URL = "http://127.0.0.1:8081";
    process.env.LOCAL_LLM_MODEL = "Turkish-Gemma-9b";
    delete process.env.OPENAI_API_KEY;
    delete process.env.XAI_API_KEY;
    delete process.env.HUGGINGFACE_API_KEY;
    process.env.OLLAMA_BASE_URL = "";

    const runChatMock = vi.fn()
      // pass 1: initial draft
      .mockResolvedValueOnce({
        provider: "local",
        model: "Turkish-Gemma-9b",
        endpointUrl: "http://127.0.0.1:8081",
        content: "draft",
        policyAudit: { pass: 1 },
      })
      // pass 2: invalid revision -> triggers 3rd repair pass
      .mockResolvedValueOnce({
        provider: "local",
        model: "Turkish-Gemma-9b",
        endpointUrl: "http://127.0.0.1:8081",
        content: "still invalid",
        policyAudit: { pass: 2 },
      })
      // pass 3: valid repaired output
      .mockResolvedValueOnce({
        provider: "local",
        model: "Turkish-Gemma-9b",
        endpointUrl: "http://127.0.0.1:8081",
        content: validTurkishPayload("Onarilan Baslik"),
        policyAudit: { pass: 3 },
      });

    registerMock("../src/services/llmGateway/index.js", () => ({
      llmGatewayService: { runPrompt: vi.fn(), runChat: runChatMock },
    }));

    const { generateArticleVariant } = await import("../src/services/articleVariants.js");
    const result = await generateArticleVariant({
      article: baseArticle,
      sourceLanguage: "en",
      targetLanguage: "tr",
      tone: "playful",
      contextLevel: "ev,sdv",
    });

    expect(result.provider).toBe("local_llm");
    expect(result.response.rewrite_passes).toBe(3);
    expect(result.response.policy_audits).toHaveLength(3);
    expect(result.output.title).toBe("Onarilan Baslik");

    // Non-Error rejection falls back to generic ArticleVariantError
    runChatMock.mockRejectedValueOnce("string-failure");
    await expect(generateArticleVariant({
      article: baseArticle,
      sourceLanguage: "en",
      targetLanguage: "tr",
      tone: "playful",
      contextLevel: "ev",
    })).rejects.toThrow("Article variant generation failed");
  });
});
