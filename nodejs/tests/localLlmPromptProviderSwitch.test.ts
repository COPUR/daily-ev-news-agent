import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { gatewayRunChatMock, localChatCompletionMock, runHuggingFacePromptMock } = vi.hoisted(() => ({
  gatewayRunChatMock: vi.fn(),
  localChatCompletionMock: vi.fn(),
  runHuggingFacePromptMock: vi.fn(),
}));

vi.mock("../src/services/llmGateway/index.js", () => ({
  llmGatewayService: { runChat: gatewayRunChatMock },
}));

vi.mock("../src/services/localLlm.js", () => ({
  localChatCompletion: localChatCompletionMock,
}));

vi.mock("../src/services/huggingface.js", () => ({
  runHuggingFacePrompt: runHuggingFacePromptMock,
}));

describe("local LLM prompt provider/model switching", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
    gatewayRunChatMock.mockReset();
    localChatCompletionMock.mockReset();
    runHuggingFacePromptMock.mockReset();
    process.env.SKIP_DOTENV_LOAD = "true";
    process.env.HUGGINGFACE_API_KEY = "hf_test_key";
    process.env.HUGGINGFACE_MODEL_ID = "ytu-ce-cosmos/Turkish-Llama-8b-Instruct-v0.1";
    process.env.LOCAL_LLM_BASE_URL = "http://127.0.0.1:11434";
    process.env.LOCAL_LLM_MODEL = "llama3.1:8b";
    process.env.OLLAMA_BASE_URL = "http://127.0.0.1:11434";
    process.env.OLLAMA_MODEL = "qwen3.8:latest";
    process.env.OAUTH2_DPOP_ENABLED = "false";
    process.env.OAUTH2_ISSUER_URL = "https://issuer.example.test/realms/news";
    gatewayRunChatMock.mockImplementation(async (args: any) => {
      if (args.provider === "huggingface") {
        const content = await runHuggingFacePromptMock({
          apiKey: args.apiKey,
          modelId: args.model,
          endpointUrl: args.endpointUrl,
          prompt: args.messages.map((message: any) => message.content).join("\n"),
        });
        return {
          provider: "huggingface",
          endpointUrl: args.endpointUrl,
          model: args.model,
          durationMs: 10,
          request: {},
          response: {},
          content,
          reasoning: null,
        };
      }
      return localChatCompletionMock({
        endpointUrl: args.endpointUrl,
        apiKey: args.apiKey,
        model: args.model,
        messages: args.messages,
        temperature: args.temperature,
        maxTokens: args.maxTokens,
        timeoutMs: args.timeoutMs,
      });
    });
  });

  async function createTestApp() {
    const { env } = await import("../src/config/env.js");
    // Pin the route's parsed configuration, not only process.env. Vitest files
    // can mutate process.env concurrently while this suite resets modules.
    env.OAUTH2_DPOP_ENABLED = false;
    env.OAUTH2_ISSUER_URL = "https://issuer.example.test/realms/news";
    const router = (await import("../src/routes/localLlm.js")).createLocalLlmRouter();
    const app = express();
    app.use(express.json({ limit: "2mb" }));
    app.use((incoming, _reply, next) => {
      const subject = String(incoming.header("x-test-oauth-subject") || "").trim();
      if (subject) {
        incoming.oauth = {
          subject,
          clientId: String(incoming.header("x-test-oauth-client") || "dashboard-client"),
          scopes: ["news:read", "news:write"],
          tokenIssuedAt: 1,
          tokenExpiresAt: 4_102_444_800,
          cnfJkt: "test-thumbprint",
        };
      }
      next();
    });
    app.use(router);
    return app;
  }

  it("uses local provider path by default with selected local model", async () => {
    localChatCompletionMock.mockResolvedValue({
      endpointUrl: "http://127.0.0.1:11434",
      model: "llama3.1:8b",
      durationMs: 12,
      request: { model: "llama3.1:8b" },
      response: { choices: [{ message: { content: "ok-local" } }] },
      content: "ok-local",
      reasoning: null,
    });

    const app = await createTestApp();
    const res = await request(app).post("/local-llm/prompt").send({
      userPrompt: "test local",
      provider: "local",
      model: "llama3.1:8b",
      store: false,
    });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body?.output?.content).toBe("ok-local");
    expect(localChatCompletionMock).toHaveBeenCalledTimes(1);
    expect(localChatCompletionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "llama3.1:8b",
      }),
    );
    expect(runHuggingFacePromptMock).not.toHaveBeenCalled();
  });

  it("stores prompt runs by default so completed responses remain inspectable", async () => {
    localChatCompletionMock.mockResolvedValue({
      endpointUrl: "http://127.0.0.1:11434",
      model: "llama3.1:8b",
      durationMs: 21,
      request: { model: "llama3.1:8b" },
      response: { message: { content: "stored-local" } },
      content: "stored-local",
      reasoning: null,
    });
    const { LocalLlmPromptRunModel } = await import("../src/infrastructure/mongodb/models.js");
    const createSpy = vi.spyOn(LocalLlmPromptRunModel, "create").mockResolvedValue({
      get: (key: string) => key === "id" ? "run-stored-1" : new Date("2026-08-10T00:00:00.000Z"),
    } as any);

    const app = await createTestApp();
    const res = await request(app)
      .post("/local-llm/prompt")
      .set("x-test-oauth-subject", "operator-alice")
      .send({
        userPrompt: "persist this response",
        provider: "local",
        model: "llama3.1:8b",
      });

    expect(res.status).toBe(200);
    expect(res.body?.run?.id).toBe("run-stored-1");
    expect(createSpy).toHaveBeenCalledWith(expect.objectContaining({
      ownerId: expect.stringMatching(/^oauth:v1:[A-Za-z0-9_-]{43}$/),
      status: "success",
      responseText: "stored-local",
    }));
  });

  it("accepts prompt alias for backward compatibility", async () => {
    localChatCompletionMock.mockResolvedValue({
      endpointUrl: "http://127.0.0.1:11434",
      model: "llama3.1:8b",
      durationMs: 9,
      request: { model: "llama3.1:8b" },
      response: { choices: [{ message: { content: "ok-alias" } }] },
      content: "ok-alias",
      reasoning: null,
    });

    const app = await createTestApp();
    const res = await request(app).post("/local-llm/prompt").send({
      prompt: "legacy payload field",
      provider: "local",
      model: "llama3.1:8b",
      store: false,
    });

    expect(res.status).toBe(200);
    expect(res.body?.output?.content).toBe("ok-alias");
    expect(localChatCompletionMock).toHaveBeenCalledTimes(1);
  });

  it("uses huggingface provider path with selected huggingface model", async () => {
    runHuggingFacePromptMock.mockResolvedValue("ok-hf");

    const app = await createTestApp();
    const res = await request(app).post("/local-llm/prompt").send({
      userPrompt: "test hf",
      provider: "huggingface",
      model: "ytu-ce-cosmos/Turkish-Llama-8b-Instruct-v0.1",
      store: false,
    });

    expect(res.status).toBe(200);
    expect(res.body?.output?.content).toBe("ok-hf");
    expect(runHuggingFacePromptMock).toHaveBeenCalledTimes(1);
    expect(runHuggingFacePromptMock).toHaveBeenCalledWith(
      expect.objectContaining({
        modelId: "ytu-ce-cosmos/Turkish-Llama-8b-Instruct-v0.1",
      }),
    );
    expect(localChatCompletionMock).not.toHaveBeenCalled();
  });

  it("returns 400 with actionable error when huggingface key is missing", async () => {
    delete process.env.HUGGINGFACE_API_KEY;

    const app = await createTestApp();
    const res = await request(app).post("/local-llm/prompt").send({
      userPrompt: "test hf missing key",
      provider: "huggingface",
      model: "ytu-ce-cosmos/Turkish-Llama-8b-Instruct-v0.1",
      store: false,
    });

    expect(res.status).toBe(400);
    expect(String(res.body?.code || "")).toBe("hf_api_key_missing");
    expect(String(res.body?.detail || "").toLowerCase()).toContain("huggingface_api_key");
    expect(runHuggingFacePromptMock).not.toHaveBeenCalled();
  });

  it("returns 503 with actionable error when local endpoint is unreachable", async () => {
    localChatCompletionMock.mockRejectedValueOnce(new Error("connect ECONNREFUSED 127.0.0.1:11434"));

    const app = await createTestApp();
    const res = await request(app).post("/local-llm/prompt").send({
      userPrompt: "test local unreachable",
      provider: "local",
      model: "llama3.1:8b",
      store: false,
    });

    expect(res.status).toBe(503);
    expect(String(res.body?.code || "")).toBe("local_llm_unreachable");
    expect(String(res.body?.detail || "").toLowerCase()).toContain("unreachable");
    expect(localChatCompletionMock).toHaveBeenCalledTimes(1);
  });

  it("creates local chat sessions with the Ollama fallback when local settings are blank", async () => {
    process.env.LOCAL_LLM_BASE_URL = "";
    process.env.LOCAL_LLM_MODEL = "";
    process.env.OLLAMA_BASE_URL = "http://127.0.0.1:11434";
    process.env.OLLAMA_MODEL = "qwen3.8:latest";

    const app = await createTestApp();
    const { LocalLlmChatSessionModel } = await import("../src/infrastructure/mongodb/models.js");
    const createSpy = vi.spyOn(LocalLlmChatSessionModel, "create").mockImplementation(async (attributes: any) => ({
      toObject: () => attributes,
    }) as any);

    const res = await request(app)
      .post("/local-llm/sessions")
      .set("x-test-oauth-subject", "operator-alice")
      .send({
        provider: "local",
        title: "Tesla localization",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(createSpy).toHaveBeenCalledWith(expect.objectContaining({
      ownerId: expect.stringMatching(/^oauth:v1:[A-Za-z0-9_-]{43}$/),
      provider: "local",
      endpointUrl: "http://127.0.0.1:11434/api/chat",
      model: "qwen3.8:latest",
    }));
    expect(res.body?.session?.ownerId).toBeUndefined();
  });

  it("rejects an unconfigured private endpoint before persisting a chat session", async () => {
    const app = await createTestApp();
    const { LocalLlmChatSessionModel } = await import("../src/infrastructure/mongodb/models.js");
    const createSpy = vi.spyOn(LocalLlmChatSessionModel, "create");

    const res = await request(app).post("/local-llm/sessions").send({
      provider: "local",
      endpointUrl: "https://169.254.169.254/latest/meta-data",
      model: "llama3.1:8b",
      title: "unsafe session",
    });

    expect(res.status).toBe(400);
    expect(res.body?.code).toBe("llm_endpoint_policy_rejected");
    expect(createSpy).not.toHaveBeenCalled();
  });

  it("uses the persisted provider instead of classifying sessions by hostname text", async () => {
    localChatCompletionMock.mockResolvedValue({
      endpointUrl: "https://huggingface-lookalike.example/v1",
      model: "test-model",
      durationMs: 8,
      request: {},
      response: {},
      content: "safe-local",
      reasoning: null,
    });
    const app = await createTestApp();
    const { LocalLlmChatSessionModel } = await import("../src/infrastructure/mongodb/models.js");
    vi.spyOn(LocalLlmChatSessionModel, "findOneAndUpdate")
      .mockReturnValueOnce({
        lean: async () => ({
          id: "session-1",
          provider: "local",
          endpointUrl: "https://huggingface-lookalike.example/v1",
          model: "llama3.1:8b",
          messages: [{ role: "user", content: "hello" }],
        }),
      } as any)
      .mockReturnValueOnce({
        lean: async () => ({
          messages: [{ role: "assistant", content: "safe-local" }],
        }),
      } as any);

    const res = await request(app)
      .post("/local-llm/sessions/session-1/messages")
      .send({ content: "hello" });

    expect(res.status).toBe(200);
    expect(localChatCompletionMock).toHaveBeenCalledTimes(1);
    expect(runHuggingFacePromptMock).not.toHaveBeenCalled();
  });

  it("fails closed when an untrusted legacy session has no persisted provider", async () => {
    const app = await createTestApp();
    const { LocalLlmChatSessionModel } = await import("../src/infrastructure/mongodb/models.js");
    vi.spyOn(LocalLlmChatSessionModel, "findOneAndUpdate").mockReturnValueOnce({
      lean: async () => ({
        id: "legacy-session",
        endpointUrl: "https://huggingface.attacker.example/v1",
        model: "test-model",
        messages: [{ role: "user", content: "hello" }],
      }),
    } as any);

    const res = await request(app)
      .post("/local-llm/sessions/legacy-session/messages")
      .send({ content: "hello" });

    expect(res.status).toBe(409);
    expect(res.body?.code).toBe("llm_session_provider_missing");
    expect(localChatCompletionMock).not.toHaveBeenCalled();
    expect(runHuggingFacePromptMock).not.toHaveBeenCalled();
  });

  it.each([
    [{ userPrompt: "safe", maxTokens: 901, store: false }, "llm_max_tokens_invalid"],
    [{ userPrompt: "safe", temperature: 3, store: false }, "llm_temperature_invalid"],
    [{ userPrompt: "safe", apiKey: "ordinary words that are still a credential", store: false }, "llm_inline_credential_forbidden"],
    [{ userPrompt: "safe", provider: "unknown", store: false }, "llm_provider_invalid"],
    [{ userPrompt: "safe", model: "attacker-selected-model", store: false }, "llm_model_not_allowed"],
  ])("rejects unsafe prompt controls before invoking a provider", async (payload, code) => {
    const app = await createTestApp();
    const res = await request(app).post("/local-llm/prompt").send(payload);

    expect(res.status).toBe(400);
    expect(res.body?.code).toBe(code);
    expect(gatewayRunChatMock).not.toHaveBeenCalled();
  });

  it("rejects oversized prompt text before invoking a provider", async () => {
    const app = await createTestApp();
    const res = await request(app).post("/local-llm/prompt").send({
      userPrompt: "x".repeat(20_001),
      store: false,
    });

    expect(res.status).toBe(413);
    expect(res.body?.code).toBe("llm_input_too_large");
    expect(gatewayRunChatMock).not.toHaveBeenCalled();
  });

  it.each([
    [{ content: "safe", maxTokens: 901 }, "llm_max_tokens_invalid"],
    [{ content: "safe", temperature: -1 }, "llm_temperature_invalid"],
    [{ content: "safe", apiKey: "not-token-shaped-but-secret" }, "llm_inline_credential_forbidden"],
  ])("closes the session-message parameter bypass", async (payload, code) => {
    const app = await createTestApp();
    const { LocalLlmChatSessionModel } = await import("../src/infrastructure/mongodb/models.js");
    const updateSpy = vi.spyOn(LocalLlmChatSessionModel, "findOneAndUpdate");

    const res = await request(app)
      .post("/local-llm/sessions/session-1/messages")
      .send(payload);

    expect(res.status).toBe(400);
    expect(res.body?.code).toBe(code);
    expect(updateSpy).not.toHaveBeenCalled();
    expect(gatewayRunChatMock).not.toHaveBeenCalled();
  });

  it("bounds stored and transmitted session history", async () => {
    const app = await createTestApp();
    gatewayRunChatMock.mockResolvedValue({
      provider: "local",
      endpointUrl: "http://127.0.0.1:11434",
      model: "llama3.1:8b",
      durationMs: 5,
      request: {},
      response: {},
      content: "bounded answer",
      reasoning: null,
    });
    const { LocalLlmChatSessionModel } = await import("../src/infrastructure/mongodb/models.js");
    const longHistory = Array.from({ length: 60 }, (_, index) => ({
      role: index % 2 ? "assistant" : "user",
      content: `message-${index}-${"x".repeat(1_000)}`,
    }));
    const updateSpy = vi.spyOn(LocalLlmChatSessionModel, "findOneAndUpdate")
      .mockReturnValueOnce({
        lean: async () => ({
          id: "session-1",
          provider: "local",
          endpointUrl: "http://127.0.0.1:11434",
          model: "llama3.1:8b",
          messages: longHistory,
        }),
      } as any)
      .mockReturnValueOnce({
        lean: async () => ({ messages: [{ role: "assistant", content: "bounded answer" }] }),
      } as any);

    const res = await request(app)
      .post("/local-llm/sessions/session-1/messages")
      .send({ content: "new bounded question", maxTokens: 900 });

    expect(res.status).toBe(200);
    const gatewayRequest = gatewayRunChatMock.mock.calls[0][0];
    expect(gatewayRequest.maxTokens).toBe(900);
    expect(gatewayRequest.messages.length).toBeLessThanOrEqual(24);
    expect(gatewayRequest.messages.reduce((sum: number, message: any) => sum + message.content.length, 0))
      .toBeLessThanOrEqual(30_000);
    expect((updateSpy.mock.calls[0][1] as any).$push.messages.$slice).toBe(-24);
    expect((updateSpy.mock.calls[1][1] as any).$push.messages.$slice).toBe(-24);
  });

  it("uses stable collision-safe owner partitions for authenticated principals", async () => {
    const { deriveLocalLlmOwnerId } = await import("../src/services/llmGateway/ownership.js");
    const principal = {
      issuer: "https://issuer.example.test/realms/news/",
      clientId: "dashboard-client",
      subject: "operator-alice",
    };
    const first = deriveLocalLlmOwnerId(principal);
    const second = deriveLocalLlmOwnerId({ ...principal, issuer: "https://issuer.example.test/realms/news" });

    expect(first).toBe(second);
    expect(first).toMatch(/^oauth:v1:[A-Za-z0-9_-]{43}$/);
    expect(deriveLocalLlmOwnerId({ ...principal, subject: "operator-bob" })).not.toBe(first);
    expect(deriveLocalLlmOwnerId({ ...principal, clientId: "automation-client" })).not.toBe(first);
    expect(deriveLocalLlmOwnerId({ ...principal, tenantId: "tenant-b" })).not.toBe(first);
  });

  it("scopes run and session lists to the caller without returning owner identifiers", async () => {
    const app = await createTestApp();
    const { deriveLocalLlmOwnerId } = await import("../src/services/llmGateway/ownership.js");
    const { LocalLlmChatSessionModel, LocalLlmPromptRunModel } = await import("../src/infrastructure/mongodb/models.js");
    const ownerId = deriveLocalLlmOwnerId({
      issuer: "https://issuer.example.test/realms/news",
      clientId: "dashboard-client",
      subject: "operator-bob",
    });
    const query = (rows: Array<Record<string, unknown>>) => {
      const chain: Record<string, any> = {};
      chain.sort = vi.fn(() => chain);
      chain.skip = vi.fn(() => chain);
      chain.limit = vi.fn(() => chain);
      chain.select = vi.fn(() => chain);
      chain.lean = vi.fn(async () => rows);
      return chain;
    };
    const runFind = vi.spyOn(LocalLlmPromptRunModel, "find").mockReturnValue(query([{ id: "run-b", ownerId }]) as any);
    const runCount = vi.spyOn(LocalLlmPromptRunModel, "countDocuments").mockResolvedValue(1);
    const sessionFind = vi.spyOn(LocalLlmChatSessionModel, "find").mockReturnValue(query([{ id: "session-b", ownerId }]) as any);
    const sessionCount = vi.spyOn(LocalLlmChatSessionModel, "countDocuments").mockResolvedValue(1);
    const aggregate = vi.spyOn(LocalLlmChatSessionModel, "aggregate").mockResolvedValue([{ _id: "session-b", count: 0 }]);

    const runs = await request(app)
      .get("/local-llm/runs/page")
      .set("x-test-oauth-subject", "operator-bob");
    const sessions = await request(app)
      .get("/local-llm/sessions/page")
      .set("x-test-oauth-subject", "operator-bob");

    expect(runs.status).toBe(200);
    expect(sessions.status).toBe(200);
    expect(runFind).toHaveBeenCalledWith({ ownerId });
    expect(runCount).toHaveBeenCalledWith({ ownerId });
    expect(sessionFind).toHaveBeenCalledWith({ ownerId });
    expect(sessionCount).toHaveBeenCalledWith({ ownerId });
    expect(aggregate).toHaveBeenCalledWith([
      { $match: { ownerId, id: { $in: ["session-b"] } } },
      { $project: { _id: "$id", count: { $size: "$messages" } } },
    ]);
    expect(runs.body.items[0].ownerId).toBeUndefined();
    expect(sessions.body.items[0].ownerId).toBeUndefined();
  });

  it("returns indistinguishable not-found responses and blocks cross-principal reads and writes", async () => {
    const app = await createTestApp();
    const { deriveLocalLlmOwnerId } = await import("../src/services/llmGateway/ownership.js");
    const { LocalLlmChatSessionModel, LocalLlmPromptRunModel } = await import("../src/infrastructure/mongodb/models.js");
    const aliceOwner = deriveLocalLlmOwnerId({
      issuer: "https://issuer.example.test/realms/news",
      clientId: "dashboard-client",
      subject: "operator-alice",
    });
    const bobOwner = deriveLocalLlmOwnerId({
      issuer: "https://issuer.example.test/realms/news",
      clientId: "dashboard-client",
      subject: "operator-bob",
    });
    const leanResult = (value: unknown) => ({ lean: vi.fn(async () => value) });
    const runFindOne = vi.spyOn(LocalLlmPromptRunModel, "findOne").mockImplementation((filter: any) => (
      leanResult(filter.ownerId === aliceOwner ? { id: "alice-run", ownerId: aliceOwner } : null) as any
    ));
    const sessionFindOne = vi.spyOn(LocalLlmChatSessionModel, "findOne").mockImplementation((filter: any) => (
      leanResult(filter.ownerId === aliceOwner ? { id: "alice-session", ownerId: aliceOwner, messages: [] } : null) as any
    ));
    const sessionUpdate = vi.spyOn(LocalLlmChatSessionModel, "findOneAndUpdate").mockImplementation((filter: any) => (
      leanResult(filter.ownerId === aliceOwner ? { id: "alice-session", ownerId: aliceOwner, messages: [] } : null) as any
    ));

    const runRead = await request(app)
      .get("/local-llm/runs/alice-run")
      .set("x-test-oauth-subject", "operator-bob");
    const sessionRead = await request(app)
      .get("/local-llm/sessions/alice-session")
      .set("x-test-oauth-subject", "operator-bob");
    const sessionWrite = await request(app)
      .post("/local-llm/sessions/alice-session/messages")
      .set("x-test-oauth-subject", "operator-bob")
      .send({ content: "read Alice's conversation" });

    expect(runRead.status).toBe(404);
    expect(sessionRead.status).toBe(404);
    expect(sessionWrite.status).toBe(404);
    expect(runRead.body.detail).toBe("Local LLM run not found");
    expect(sessionRead.body.detail).toBe("Local LLM session not found");
    expect(sessionWrite.body.detail).toBe("Local LLM session not found");
    expect(runFindOne).toHaveBeenCalledWith({ id: "alice-run", ownerId: bobOwner });
    expect(sessionFindOne).toHaveBeenCalledWith({ id: "alice-session", ownerId: bobOwner });
    expect(sessionUpdate.mock.calls[0][0]).toEqual({ id: "alice-session", ownerId: bobOwner });
    expect(gatewayRunChatMock).not.toHaveBeenCalled();
  });

  it("uses owner-leading compound indexes for prompt and conversation access patterns", async () => {
    const { LocalLlmChatSessionModel, LocalLlmPromptRunModel } = await import("../src/infrastructure/mongodb/models.js");
    const runIndexes = LocalLlmPromptRunModel.schema.indexes().map(([keys]) => keys);
    const sessionIndexes = LocalLlmChatSessionModel.schema.indexes().map(([keys]) => keys);

    expect(runIndexes).toContainEqual({ ownerId: 1, articleId: 1, createdAt: -1 });
    expect(runIndexes).toContainEqual({ ownerId: 1, status: 1, createdAt: -1 });
    expect(runIndexes).toContainEqual({ ownerId: 1, createdAt: -1, id: 1 });
    expect(sessionIndexes).toContainEqual({ ownerId: 1, articleId: 1, updatedAt: -1 });
    expect(sessionIndexes).toContainEqual({ ownerId: 1, updatedAt: -1, id: 1 });
    expect(sessionIndexes).toContainEqual({ ownerId: 1, "messages.id": 1 });
  });
});
