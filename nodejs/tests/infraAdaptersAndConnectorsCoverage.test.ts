import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { RunStatus, Topic } from "../src/domain/persistence.js";

const MOCKED_MODULES = [
  "axios",
  "@xdevplatform/xdk",
  "../src/config/env.js",
  "../src/services/eventing/outbox.js",
  "../src/services/scheduler.js",
  "../src/infrastructure/mongodb/connection.js",
  "../src/infrastructure/mongodb/models.js",
  "../src/services/extraction.js",
  "../src/services/taxonomy.js",
  "../src/services/newsAnalysis.js",
  "../src/utils/logger.js",
  "../src/services/xOAuth/index.js",
  "../src/services/llmGateway/index.js",
] as const;

let envSnapshot: Record<string, string | undefined> = {};

function restoreProcessEnv(snapshot: Record<string, string | undefined>): void {
  for (const key of Object.keys(process.env)) {
    if (!(key in snapshot)) {
      delete process.env[key];
    }
  }
  for (const [key, value] of Object.entries(snapshot)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

function unmockAll(): void {
  for (const moduleId of MOCKED_MODULES) {
    vi.doUnmock(moduleId);
  }
}

function queryChain<T>(result: T) {
  const chain: any = {
    sort: vi.fn(() => chain),
    limit: vi.fn(() => chain),
    select: vi.fn(() => chain),
    lean: vi.fn(async () => result),
  };
  return chain;
}

beforeAll(() => {
  envSnapshot = { ...process.env };
});

afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
  unmockAll();
  vi.resetModules();
  restoreProcessEnv(envSnapshot);
});

afterAll(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
  unmockAll();
  vi.resetModules();
  restoreProcessEnv(envSnapshot);
});

describe("pipelinePreflightAdapter (inspectPipelinePreflight)", () => {
  async function loadPreflight(options: {
    envOverrides?: Record<string, unknown>;
    axiosGet?: unknown;
    pingDatabase?: unknown;
    sourceCount?: unknown;
    activeRuns?: unknown;
    outboxFailureCount?: unknown;
    outboxStatus?: { started: boolean; connected: boolean };
    schedulerRunning?: boolean;
  } = {}) {
    vi.resetModules();
    const env = {
      LLM_PROVIDER: "ollama",
      LOCAL_LLM_BASE_URL: "http://127.0.0.1:11434/v1",
      LOCAL_LLM_MODEL: "qwen3.8:latest",
      OLLAMA_BASE_URL: "http://localhost:11434",
      OLLAMA_MODEL: "qwen3.8:latest",
      OPENAI_API_KEY: "",
      OPENAI_MODEL: "gpt-4o-mini",
      HUGGINGFACE_API_KEY: "",
      HUGGINGFACE_MODEL_ID: "hf-model",
      XAI_API_KEY: "",
      XAI_MODEL: "grok-4",
      EVENT_OUTBOX_ENABLED: true,
      EVENT_OUTBOX_DISPATCHER_ENABLED: true,
      ...options.envOverrides,
    };
    const axios = {
      get: options.axiosGet ?? vi.fn(async () => ({ data: { models: [{ name: "qwen3.8:latest" }] } })),
      isAxiosError: (err: unknown) => Boolean((err as { isAxiosError?: boolean })?.isAxiosError),
    };
    const pingDatabase = options.pingDatabase ?? vi.fn(async () => ({ writablePrimary: true, topology: "replicaSet" }));
    const SourceModel = { countDocuments: options.sourceCount ?? vi.fn(async () => 4) };
    const PipelineRunModel = {
      find: vi.fn(() => ({
        sort: vi.fn().mockReturnThis(),
        limit: vi.fn().mockReturnThis(),
        select: vi.fn().mockReturnThis(),
        lean: typeof options.activeRuns === "function"
          ? options.activeRuns
          : vi.fn(async () => options.activeRuns ?? []),
      })),
    };
    const EventOutboxModel = { countDocuments: options.outboxFailureCount ?? vi.fn(async () => 0) };
    const getEventOutboxDispatcher = vi.fn(() => ({
      getStatus: () => options.outboxStatus ?? { started: true, connected: true },
    }));
    const schedulerStatus = vi.fn(() => ({ running: options.schedulerRunning ?? true }));

    vi.doMock("axios", () => ({ default: axios }));
    vi.doMock("../src/config/env.js", () => ({ env }));
    vi.doMock("../src/infrastructure/mongodb/connection.js", () => ({ pingDatabase }));
    vi.doMock("../src/infrastructure/mongodb/models.js", () => ({
      EventOutboxModel,
      PipelineRunModel,
      SourceModel,
    }));
    vi.doMock("../src/services/eventing/outbox.js", () => ({ getEventOutboxDispatcher }));
    vi.doMock("../src/services/scheduler.js", () => ({ schedulerStatus }));

    const { inspectPipelinePreflight } = await import(
      "../src/infrastructure/pipeline/pipelinePreflightAdapter.js"
    );
    return { inspectPipelinePreflight, axios };
  }

  it("returns ready when database, sources, outbox, scheduler, and ollama model are healthy", async () => {
    const { inspectPipelinePreflight, axios } = await loadPreflight();
    const result = await inspectPipelinePreflight();

    expect(result.ready).toBe(true);
    expect(result.blockers).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(axios.get).toHaveBeenCalledWith("http://localhost:11434/api/tags", { timeout: 3000 });
  });

  it("handles local LLM /v1 stripping and missing-model / unreachable probes", async () => {
    const { inspectPipelinePreflight: readyLocal, axios } = await loadPreflight({
      envOverrides: { LLM_PROVIDER: "local", LOCAL_LLM_BASE_URL: "http://127.0.0.1:8080/v1/", LOCAL_LLM_MODEL: "llama-3" },
      axiosGet: vi.fn(async () => ({ data: { data: [{ id: "llama-3:q4" }] } })),
    });
    const res1 = await readyLocal();
    expect(axios.get).toHaveBeenCalledWith("http://127.0.0.1:8080/v1/models", { timeout: 3000 });
    expect(res1.warnings).toEqual([]);

    const { inspectPipelinePreflight: missingModel } = await loadPreflight({
      envOverrides: { LLM_PROVIDER: "ollama" },
      axiosGet: vi.fn(async () => ({ data: { models: [{ model: "other-model" }] } })),
    });
    const res2 = await missingModel();
    expect(res2.warnings.some((w) => w.id === "llm.active_provider" && w.detail.includes("not listed"))).toBe(true);

    const { inspectPipelinePreflight: probeError } = await loadPreflight({
      envOverrides: { LLM_PROVIDER: "local" },
      axiosGet: vi.fn(async () => {
        throw new Error("ECONNREFUSED");
      }),
    });
    const res3 = await probeError();
    expect(res3.warnings.some((w) => w.id === "llm.active_provider" && w.detail.includes("Local model probe failed"))).toBe(true);
  });

  it("handles external/none LLM providers and database/source/active-run blockers", async () => {
    const { inspectPipelinePreflight: noneLlm } = await loadPreflight({
      envOverrides: { LLM_PROVIDER: "none" },
    });
    const noneRes = await noneLlm();
    expect(noneRes.warnings.some((w) => w.id === "llm.active_provider")).toBe(true);

    const { inspectPipelinePreflight: unconfiguredOpenAi } = await loadPreflight({
      envOverrides: { LLM_PROVIDER: "openai", OPENAI_API_KEY: "" },
    });
    const openAiWarn = await unconfiguredOpenAi();
    expect(openAiWarn.warnings.some((w) => w.id === "llm.active_provider")).toBe(true);

    const { inspectPipelinePreflight: configuredXai } = await loadPreflight({
      envOverrides: { LLM_PROVIDER: "xai", XAI_API_KEY: "configured-placeholder" },
    });
    const xaiRes = await configuredXai();
    expect(xaiRes.checks.find((c) => c.id === "llm.active_provider")?.status).toBe("ready");

    const { inspectPipelinePreflight: blockedRun } = await loadPreflight({
      pingDatabase: vi.fn(async () => {
        throw new Error("mongo down");
      }),
      sourceCount: vi.fn(async () => {
        throw new Error("source error");
      }),
      activeRuns: [
        { _id: "run-99", trigger: "manual", startedAt: new Date("2026-09-10T10:00:00.000Z") },
      ],
      outboxFailureCount: vi.fn(async () => 2),
      schedulerRunning: false,
    });
    const blockedRes = await blockedRun();
    expect(blockedRes.ready).toBe(false);
    expect(blockedRes.blockers.map((b) => b.id)).toEqual([
      "database.mongodb",
      "sources.enabled",
      "pipeline.active_run",
    ]);
    expect(blockedRes.warnings.map((w) => w.id)).toContain("runtime.scheduler");
    expect(blockedRes.warnings.map((w) => w.id)).toContain("eventing.outbox_dispatcher");
  });
});

describe("XdkOAuthProvider and EditorialXPublishingAdapter", () => {
  it("delegates OAuth2 and Client API calls cleanly via @xdevplatform/xdk", async () => {
    vi.resetModules();

    const setPkceParameters = vi.fn(async () => undefined);
    const getAuthorizationUrl = vi.fn(() => "https://x.com/i/oauth2/authorize?state=st-1");
    const exchangeCode = vi.fn(async () => ({
      access_token: "acc-1",
      refresh_token: "ref-1",
      expires_in: 7200,
      scope: "tweet.read tweet.write",
      token_type: "Bearer",
    }));
    const refreshToken = vi.fn(async () => ({
      access_token: "acc-2",
      expires_in: 3600,
      token_type: "BEARER",
    }));
    const oauthInstances: unknown[] = [];

    class MockOAuth2 {
      constructor(public readonly cfg: unknown) {
        oauthInstances.push(cfg);
      }
      setPkceParameters = setPkceParameters;
      getAuthorizationUrl = getAuthorizationUrl;
      exchangeCode = exchangeCode;
      refreshToken = refreshToken;
    }

    const getMe = vi.fn(async () => ({ data: { id: "u-1", username: "ev_news_editorial" } }));
    const createPost = vi.fn(async () => ({ data: { id: "p-1" } }));
    const getById = vi.fn()
      .mockResolvedValueOnce({ data: { id: "p-1" } })
      .mockResolvedValueOnce({ data: undefined });
    const clientInstances: unknown[] = [];

    class MockClient {
      constructor(public readonly cfg: unknown) {
        clientInstances.push(cfg);
      }
      users = { getMe };
      posts = { create: createPost, getById };
    }

    vi.doMock("@xdevplatform/xdk", () => ({ Client: MockClient, OAuth2: MockOAuth2 }));
    vi.doMock("../src/config/env.js", () => ({ env: { REQUEST_TIMEOUT_SECONDS: 15 } }));

    const { XdkOAuthProvider } = await import("../src/infrastructure/x/xdkOAuthProvider.js");
    const provider = new XdkOAuthProvider();
    const cfg = { clientId: "cid", clientSecret: "csec", redirectUri: "http://127.0.0.1:8000/cb" };

    const authUrl = await provider.authorizationUrl({
      ...cfg,
      scopes: ["tweet.read", "tweet.write"],
      state: "st-1",
      codeVerifier: "ver-1",
    });
    expect(authUrl).toBe("https://x.com/i/oauth2/authorize?state=st-1");
    expect(setPkceParameters).toHaveBeenCalledWith("ver-1");
    expect(oauthInstances[0]).toEqual({
      clientId: "cid",
      clientSecret: "csec",
      redirectUri: "http://127.0.0.1:8000/cb",
      scope: ["tweet.read", "tweet.write"],
    });

    const exchanged = await provider.exchangeCode({
      ...cfg,
      code: "code-1",
      codeVerifier: "ver-1",
      scopes: ["tweet.read"],
    });
    expect(exchanged).toEqual({
      accessToken: "acc-1",
      refreshToken: "ref-1",
      expiresInSeconds: 7200,
      scopes: ["tweet.read", "tweet.write"],
      tokenType: "bearer",
    });

    const refreshed = await provider.refreshAccessToken({
      ...cfg,
      refreshToken: "ref-1",
      scopes: ["tweet.read"],
    });
    expect(refreshed).toEqual({
      accessToken: "acc-2",
      refreshToken: undefined,
      expiresInSeconds: 3600,
      scopes: [],
      tokenType: "bearer",
    });

    await expect(provider.getMe("acc-2")).resolves.toEqual({ id: "u-1", username: "ev_news_editorial" });
    await expect(provider.createPost("acc-2", "Hello EV")).resolves.toEqual({ id: "p-1" });
    await expect(provider.getPost("acc-2", "p-1")).resolves.toEqual({ id: "p-1" });
    await expect(provider.getPost("acc-2", "p-missing")).resolves.toBeNull();
    expect(clientInstances[0]).toEqual({
      accessToken: "acc-2",
      timeout: 15000,
      retry: false,
      maxRetries: 0,
    });
  });

  it("delegates preflight and post in EditorialXPublishingAdapter", async () => {
    const { EditorialXPublishingAdapter } = await import(
      "../src/infrastructure/x/editorialXPublishingAdapter.js"
    );
    const oauth = {
      preflight: vi.fn(async () => ({ connected: true, username: "ev_news_editorial" })),
      publish: vi.fn(async () => ({ tweetId: "99", url: "https://x.com/ev/status/99", postedAt: "2026-09-10T10:00:00.000Z" })),
    };
    const adapter = new EditorialXPublishingAdapter(oauth as any);

    await expect(adapter.preflight()).resolves.toEqual({ connected: true, username: "ev_news_editorial" });
    await expect(adapter.post("Published text")).resolves.toEqual({
      tweetId: "99",
      url: "https://x.com/ev/status/99",
      postedAt: "2026-09-10T10:00:00.000Z",
    });
    expect(oauth.publish).toHaveBeenCalledWith("Published text");
  });
});

describe("enrichment service (enrichArticle)", () => {
  async function loadEnrichment(options: {
    article?: Record<string, unknown> | null;
    source?: Record<string, unknown> | null;
    envOverrides?: Record<string, unknown>;
    extractFullTextFromUrl?: unknown;
    runConfiguredNewsAnalysis?: unknown;
    axiosPost?: unknown;
  } = {}) {
    vi.resetModules();
    const ArticleModel = {
      findById: vi.fn(() => queryChain(options.article === undefined ? null : options.article)),
      updateOne: vi.fn(async () => ({ modifiedCount: 1 })),
    };
    const SourceModel = {
      findById: vi.fn(() => queryChain(options.source === undefined ? { config: {} } : options.source)),
    };
    const env = {
      NEWS_ANALYSIS_AI_ENABLED: false,
      LLM_PROVIDER: "ollama",
      OLLAMA_MODEL: "qwen3.8:latest",
      SERPER_API_KEY: "",
      SERPER_ENDPOINT: "https://google.serper.dev/search",
      REQUEST_TIMEOUT_SECONDS: 20,
      USER_AGENT: "TestAgent/1.0",
      ...options.envOverrides,
    };
    const extractFullTextFromUrl = options.extractFullTextFromUrl ?? vi.fn(async () => ({
      text: "Extracted article body text.",
      language: "en",
      blocked: false,
      blockedReason: null,
      finalUrl: "https://example.com/final",
    }));
    const classifyTopic = vi.fn(() => Topic.BATTERY);
    const extractFacts = vi.fn(() => ({
      who: ["CATL"],
      what: "CATL unveiled a battery pack.",
      when: null,
      where: "example.com",
      numbers: [{ value: "100", unit: "kWh" }],
      captured_at: "2026-09-10T10:00:00.000Z",
    }));
    const parseSourceSignalConfig = vi.fn(() => ({ includeKeywords: [], excludeKeywords: [], termPacks: [], minSignalScore: 0 }));
    const evaluate2026Signal = vi.fn(() => ({
      signalScore: 5,
      accepted: true,
      skipReason: null,
      jargonScore: 2,
      trendPack: "battery_pack",
      is2026Trend: true,
      includeHits: ["battery"],
      excludeHits: [],
      jargonHits: ["kwh"],
      packHits: [{ packId: "p1", label: "Pack 1", groupLabel: "General", matchCount: 1 }],
      signals: { battery: true },
    }));
    const runConfiguredNewsAnalysis = options.runConfiguredNewsAnalysis ?? vi.fn(async () => ({
      status: "completed",
      advisory: true,
      summary: "AI insight",
    }));
    const logger = { warn: vi.fn() };
    const axios = { post: options.axiosPost ?? vi.fn(async () => ({ data: { organic: [] } })) };

    vi.doMock("axios", () => ({ default: axios }));
    vi.doMock("../src/infrastructure/mongodb/models.js", () => ({ ArticleModel, SourceModel }));
    vi.doMock("../src/config/env.js", () => ({ env }));
    vi.doMock("../src/services/extraction.js", () => ({
      classifyTopic,
      extractFacts,
      extractFullTextFromUrl,
    }));
    vi.doMock("../src/services/taxonomy.js", () => ({
      evaluate2026Signal,
      parseSourceSignalConfig,
    }));
    vi.doMock("../src/services/newsAnalysis.js", () => ({ runConfiguredNewsAnalysis }));
    vi.doMock("../src/utils/logger.js", () => ({ logger }));

    const { enrichArticle } = await import("../src/services/enrichment.js");
    return {
      enrichArticle,
      ArticleModel,
      SourceModel,
      extractFullTextFromUrl,
      runConfiguredNewsAnalysis,
      logger,
      axios,
    };
  }

  it("returns early when article is not found", async () => {
    const { enrichArticle, SourceModel, ArticleModel } = await loadEnrichment({ article: null });
    await enrichArticle("missing-id");
    expect(SourceModel.findById).not.toHaveBeenCalled();
    expect(ArticleModel.updateOne).not.toHaveBeenCalled();
  });

  it("extracts full text, evaluates signals, runs AI analysis, and upserts related links", async () => {
    const axiosPost = vi.fn(async () => ({
      data: {
        organic: [
          { link: "https://rel.example/1", title: "Related 1", snippet: "Snippet 1" },
          { link: "https://rel.example/2" },
        ],
      },
    }));
    const ctx = await loadEnrichment({
      article: {
        _id: "art-1",
        sourceId: "src-1",
        title: "CATL 100 kWh Battery",
        summary: "Short summary",
        fullText: null,
        language: "en",
        url: "https://example.com/original",
      },
      source: { config: { articleJsRender: true } },
      envOverrides: {
        NEWS_ANALYSIS_AI_ENABLED: true,
        LLM_PROVIDER: "ollama",
        SERPER_API_KEY: "serper-placeholder",
      },
      axiosPost,
    });

    await ctx.enrichArticle("art-1");

    expect(ctx.extractFullTextFromUrl).toHaveBeenCalledWith("https://example.com/original", { jsRender: true });
    expect(ctx.runConfiguredNewsAnalysis).toHaveBeenCalledTimes(1);
    expect(ctx.ArticleModel.updateOne).toHaveBeenNthCalledWith(
      1,
      { _id: "art-1" },
      {
        $set: expect.objectContaining({
          fullText: "Extracted article body text.",
          language: "en",
          topic: Topic.BATTERY,
          entities: { companies: ["CATL"] },
          is2026Trend: true,
          extractedFacts: expect.objectContaining({
            ai_analysis: { status: "completed", advisory: true, summary: "AI insight" },
            retrieval: expect.objectContaining({
              blocked: false,
              resolved_url: "https://example.com/final",
              js_render: true,
              text_chars: 28,
            }),
          }),
        }),
      },
    );
    expect(ctx.ArticleModel.updateOne).toHaveBeenNthCalledWith(
      2,
      { _id: "art-1" },
      {
        $set: {
          relatedLinks: [
            { url: "https://rel.example/1", title: "Related 1", snippet: "Snippet 1", sourceEngine: "serper" },
            { url: "https://rel.example/2", title: null, snippet: null, sourceEngine: "serper" },
          ],
        },
      },
    );
  });

  it("skips extraction when fullText exists and handles AI and Serper failures gracefully", async () => {
    const ctx = await loadEnrichment({
      article: {
        _id: "art-2",
        sourceId: "src-2",
        title: "Existing FullText Story",
        summary: null,
        fullText: "Already extracted body",
        language: "tr",
        url: "https://example.com/story",
      },
      envOverrides: {
        NEWS_ANALYSIS_AI_ENABLED: true,
        LLM_PROVIDER: "ollama",
        OLLAMA_MODEL: "qwen3.8:latest",
        SERPER_API_KEY: "serper-placeholder",
      },
      runConfiguredNewsAnalysis: vi.fn(async () => {
        throw new TypeError("analysis failed");
      }),
      axiosPost: vi.fn(async () => {
        throw new Error("serper down");
      }),
    });

    await expect(ctx.enrichArticle("art-2")).resolves.toBeUndefined();
    expect(ctx.extractFullTextFromUrl).not.toHaveBeenCalled();
    expect(ctx.logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: "news_analysis_failed", articleId: "art-2", errorType: "TypeError" }),
      expect.any(String),
    );
    expect(ctx.ArticleModel.updateOne).toHaveBeenCalledTimes(1);
    const updateSet = (ctx.ArticleModel.updateOne.mock.calls[0][1] as any).$set;
    expect(updateSet.extractedFacts.ai_analysis).toEqual({
      status: "failed",
      advisory: true,
      provider: "ollama",
      model: "qwen3.8:latest",
    });
  });
});

describe("xPublisher service (buildXPostText & postToX)", () => {
  class MockXOAuthError extends Error {
    constructor(
      message: string,
      public readonly code: string,
      public readonly statusCode = 400,
      public readonly outcome: "failed" | "uncertain" = "failed",
    ) {
      super(message);
    }
  }

  async function loadXPublisher(options: {
    envOverrides?: Record<string, unknown>;
    publishFn?: unknown;
    axiosPost?: unknown;
    axiosGet?: unknown;
  } = {}) {
    vi.resetModules();
    const env = {
      X_PREMIUM_POST_MAX_CHARACTERS: 40,
      REQUEST_TIMEOUT_SECONDS: 10,
      TWITTER_USER_ACCESS_TOKEN: "",
      TWITTER_API_KEY: "",
      TWITTER_API_SECRET: "",
      TWITTER_ACCESS_TOKEN: "",
      TWITTER_ACCESS_TOKEN_SECRET: "",
      TWITTER_POST_HANDLE: "",
      ...options.envOverrides,
    };
    const publish = options.publishFn ?? vi.fn(async () => {
      throw new MockXOAuthError("not connected", "x_oauth_not_connected", 503);
    });
    const axios = {
      post: options.axiosPost ?? vi.fn(async () => ({ data: { data: { id: "123456" } } })),
      get: options.axiosGet ?? vi.fn(async () => ({ data: { data: { id: "123456" } } })),
      isAxiosError: (err: unknown) => Boolean((err as { isAxiosError?: boolean })?.isAxiosError),
    };

    vi.doMock("axios", () => ({ default: axios }));
    vi.doMock("../src/config/env.js", () => ({ env }));
    vi.doMock("../src/services/xOAuth/index.js", () => ({
      XOAuthError: MockXOAuthError,
      xOAuthService: () => ({ publish }),
    }));

    const mod = await import("../src/services/xPublisher.js");
    return { ...mod, axios, publish };
  }

  it("builds formatted and truncated X post text for EN and TR", async () => {
    const { buildXPostText } = await loadXPublisher({
      envOverrides: { X_PREMIUM_POST_MAX_CHARACTERS: 30 },
    });

    expect(buildXPostText("Headline", "First line\nSecond line", "tr")).toBe("Headline | First line | #TR");
    const long = buildXPostText("Very Long Headline", "With extra body text here", "en");
    expect(long.endsWith("…")).toBe(true);
    expect([...long].length).toBeLessThanOrEqual(30);
  });

  it("validates empty posts and classifies OAuth2 preflight/publish errors", async () => {
    const emptyCtx = await loadXPublisher();
    await expect(emptyCtx.postToX("   ")).rejects.toThrow("X post content is empty");

    const oauthErrCtx = await loadXPublisher({
      publishFn: vi.fn(async () => {
        throw new MockXOAuthError("token refresh failed", "x_token_refresh_failed", 401, "failed");
      }),
    });
    await expect(oauthErrCtx.postToX("EV news")).rejects.toMatchObject({
      message: "token refresh failed",
      outcome: "failed",
    });

    const unexpectedErrCtx = await loadXPublisher({
      publishFn: vi.fn(async () => {
        throw new Error("boom");
      }),
    });
    await expect(unexpectedErrCtx.postToX("EV news")).rejects.toMatchObject({
      message: "X OAuth2 publishing preflight failed",
      outcome: "failed",
    });
  });

  it("falls back to Bearer token or OAuth 1.0a HMAC-SHA1 and handles post verification and error classification", async () => {
    const unconfigured = await loadXPublisher();
    await expect(unconfigured.postToX("EV news")).rejects.toThrow(
      "X posting is unconfigured. Set TWITTER_USER_ACCESS_TOKEN or the OAuth 1.0a API/access token pair",
    );

    const bearerCtx = await loadXPublisher({
      envOverrides: {
        TWITTER_USER_ACCESS_TOKEN: "user-bearer-placeholder",
        TWITTER_POST_HANDLE: "@ev_news_tr",
      },
    });
    const bearerResult = await bearerCtx.postToX("EV update");
    expect(bearerResult.tweetId).toBe("123456");
    expect(bearerResult.url).toBe("https://x.com/ev_news_tr/status/123456");
    expect(bearerCtx.axios.post).toHaveBeenCalledWith(
      "https://api.x.com/2/tweets",
      { text: "EV update" },
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer user-bearer-placeholder" }),
      }),
    );

    const oauth1Ctx = await loadXPublisher({
      envOverrides: {
        TWITTER_API_KEY: "consumer-k",
        TWITTER_API_SECRET: "consumer-s",
        TWITTER_ACCESS_TOKEN: "acc-t",
        TWITTER_ACCESS_TOKEN_SECRET: "acc-ts",
      },
    });
    const oauth1Result = await oauth1Ctx.postToX("EV OAuth1");
    expect(oauth1Result.url).toBe("https://x.com/i/web/status/123456");
    const postAuthHeader = (oauth1Ctx.axios.post.mock.calls[0][2] as any).headers.Authorization as string;
    expect(postAuthHeader).toMatch(/^OAuth /);
    expect(postAuthHeader).toContain('oauth_signature_method="HMAC-SHA1"');

    const missingIdCtx = await loadXPublisher({
      envOverrides: { TWITTER_USER_ACCESS_TOKEN: "user-bearer-placeholder" },
      axiosPost: vi.fn(async () => ({ data: { data: {} } })),
    });
    await expect(missingIdCtx.postToX("EV update")).rejects.toThrow("X post failed: missing tweet id");

    const verifyMissingCtx = await loadXPublisher({
      envOverrides: { TWITTER_USER_ACCESS_TOKEN: "user-bearer-placeholder" },
      axiosGet: vi.fn(async () => ({ data: { data: {} } })),
    });
    await expect(verifyMissingCtx.postToX("EV update")).rejects.toThrow("X verification failed: tweet not found");

    const err4xxCtx = await loadXPublisher({
      envOverrides: { TWITTER_USER_ACCESS_TOKEN: "user-bearer-placeholder" },
      axiosPost: vi.fn(async () => {
        throw Object.assign(new Error("Bad Request"), { isAxiosError: true, response: { status: 400 } });
      }),
    });
    await expect(err4xxCtx.postToX("EV update")).rejects.toMatchObject({ outcome: "failed" });

    const err5xxCtx = await loadXPublisher({
      envOverrides: { TWITTER_USER_ACCESS_TOKEN: "user-bearer-placeholder" },
      axiosPost: vi.fn(async () => {
        throw Object.assign(new Error("Gateway Timeout"), { isAxiosError: true, response: { status: 504 } });
      }),
    });
    await expect(err5xxCtx.postToX("EV update")).rejects.toMatchObject({ outcome: "uncertain" });
  });
});

describe("connectors (grok & x)", () => {
  it("handles disabled, valid JSON, non-array, and failing responses in fetchGrok", async () => {
    vi.resetModules();
    const env = {
      XAI_API_KEY: "",
      XAI_MODEL: "grok-4",
      XAI_BASE_URL: "https://api.x.ai/v1",
      REQUEST_TIMEOUT_SECONDS: 15,
    };
    const runPrompt = vi.fn();
    vi.doMock("../src/config/env.js", () => ({ env }));
    vi.doMock("../src/services/llmGateway/index.js", () => ({
      llmGatewayService: { runPrompt },
    }));

    const { fetchGrok } = await import("../src/services/connectors/grok.js");

    const disabled = await fetchGrok({ query: "EV" }, "Grok Source");
    expect(disabled).toEqual({
      records: [],
      warnings: ["Grok connector disabled: XAI_API_KEY not configured"],
      errors: [],
    });

    env.XAI_API_KEY = "xai-placeholder";
    runPrompt.mockResolvedValueOnce({
      content: `Here is the array:\n${JSON.stringify([
        { title: "EV Deal", url: "https://example.com/ev", summary: "Sum", published_at: "2026-09-10T08:00:00.000Z" },
        { title: "", url: "https://example.com/no-title" },
        { title: "Missing URL", url: "" },
      ])}\nDone.`,
    });

    const ok = await fetchGrok({ query: "Battery", limit: 5 }, "Grok Feed");
    expect(ok.errors).toEqual([]);
    expect(ok.records).toHaveLength(2);
    expect(ok.records[0]).toMatchObject({
      externalId: "https://example.com/ev",
      title: "EV Deal",
      url: "https://example.com/ev",
      payload: { sourceName: "Grok Feed", query: "Battery" },
    });
    expect(ok.records[1].title).toBe("https://example.com/no-title");

    runPrompt.mockResolvedValueOnce({ content: "No JSON array returned" });
    const emptyArr = await fetchGrok({}, "Grok Feed");
    expect(emptyArr).toEqual({ records: [], warnings: [], errors: [] });

    runPrompt.mockRejectedValueOnce(new Error("xAI upstream timeout"));
    const errored = await fetchGrok({}, "Grok Feed");
    expect(errored.records).toEqual([]);
    expect(errored.errors[0]).toContain("Grok fetch failed for Grok Feed: xAI upstream timeout");
  });

  it("handles validation, disabled bearer, user lookup failure, tweet mapping, and axios errors in fetchX", async () => {
    vi.resetModules();
    const env = {
      TWITTER_BEARER_TOKEN: "",
      REQUEST_TIMEOUT_SECONDS: 10,
    };
    const axios = {
      get: vi.fn(),
      isAxiosError: () => false,
    };
    vi.doMock("axios", () => ({ default: axios }));
    vi.doMock("../src/config/env.js", () => ({ env }));

    const { fetchX } = await import("../src/services/connectors/x.js");

    expect(await fetchX({ handle: "" }, "X Source")).toEqual({
      records: [],
      warnings: [],
      errors: ["Missing X handle"],
    });

    expect(await fetchX({ handle: "@Tesla" }, "X Source")).toEqual({
      records: [],
      warnings: ["X connector disabled: TWITTER_BEARER_TOKEN not configured"],
      errors: [],
    });

    env.TWITTER_BEARER_TOKEN = "bearer-placeholder";
    axios.get.mockResolvedValueOnce({ data: { data: {} } });
    expect(await fetchX({ handle: "https://x.com/Tesla" }, "X Source")).toEqual({
      records: [],
      warnings: [],
      errors: ["Could not resolve X user id"],
    });

    axios.get
      .mockResolvedValueOnce({ data: { data: { id: "user-42" } } })
      .mockResolvedValueOnce({
        data: {
          data: [
            {
              id: "t-1",
              text: "T".repeat(160),
              created_at: "2026-09-10T09:30:00.000Z",
              public_metrics: { like_count: 15, retweet_count: 4 },
            },
          ],
        },
      });

    const ok = await fetchX({ handle: "@Tesla", limit: 2 }, "Tesla X");
    expect(axios.get).toHaveBeenLastCalledWith(
      "https://api.x.com/2/users/user-42/tweets",
      expect.objectContaining({
        params: expect.objectContaining({ max_results: 5 }),
      }),
    );
    expect(ok.errors).toEqual([]);
    expect(ok.records).toHaveLength(1);
    expect(ok.records[0]).toMatchObject({
      externalId: "t-1",
      title: "T".repeat(140),
      url: "https://x.com/tesla/status/t-1",
      author: "tesla",
      payload: { sourceName: "Tesla X", likes: 15, reposts: 4 },
    });

    axios.get.mockRejectedValueOnce(new Error("X rate limit"));
    const failed = await fetchX({ handle: "@Tesla" }, "Tesla X");
    expect(failed.records).toEqual([]);
    expect(failed.errors[0]).toContain("X fetch failed for Tesla X: X rate limit");
  });
});
