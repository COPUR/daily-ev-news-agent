import { beforeEach, describe, expect, it, vi } from "vitest";

const { postMock, isAxiosErrorMock } = vi.hoisted(() => ({
  postMock: vi.fn(),
  isAxiosErrorMock: vi.fn((value: unknown) => Boolean((value as any)?.isAxiosError)),
}));

vi.mock("axios", () => ({
  default: {
    post: postMock,
    isAxiosError: isAxiosErrorMock,
  },
}));

describe("local LLM endpoint compatibility", () => {
  beforeEach(() => {
    vi.resetModules();
    postMock.mockReset();
    isAxiosErrorMock.mockClear();
    process.env.LOCAL_LLM_MODEL = "test-model";
    process.env.LOCAL_LLM_TIMEOUT_SECONDS = "15";
  });

  it("uses OpenAI-compatible /v1/chat/completions for generic local endpoint", async () => {
    process.env.LOCAL_LLM_BASE_URL = "http://127.0.0.1:8081";

    postMock.mockResolvedValueOnce({
      data: {
        choices: [{ message: { content: "hello from openai-compatible" } }],
      },
    });

    const { localChatCompletion } = await import("../src/services/localLlm.js");
    const result = await localChatCompletion({
      messages: [{ role: "user", content: "ping" }],
    });

    expect(postMock).toHaveBeenCalledTimes(1);
    expect(postMock.mock.calls[0]?.[0]).toBe("http://127.0.0.1:8081/v1/chat/completions");
    expect(result.content).toBe("hello from openai-compatible");
  });

  it("prefers native Ollama /api/chat on the conventional Ollama port", async () => {
    process.env.LOCAL_LLM_BASE_URL = "http://127.0.0.1:11434";

    postMock.mockResolvedValueOnce({
      data: {
        message: { role: "assistant", content: "hello from ollama" },
      },
    });

    const { localChatCompletion } = await import("../src/services/localLlm.js");
    const result = await localChatCompletion({
      messages: [{ role: "user", content: "ping" }],
      maxTokens: 256,
      temperature: 0.2,
    });

    expect(postMock).toHaveBeenCalledTimes(1);
    expect(postMock.mock.calls[0]?.[0]).toBe("http://127.0.0.1:11434/api/chat");
    const ollamaBody = postMock.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(ollamaBody.options).toMatchObject({ temperature: 0.2, num_predict: 256 });
    expect(ollamaBody.think).toBe(false);
    expect(result.content).toBe("hello from ollama");
  });

  it("falls back to OpenAI compatibility when native Ollama chat is unavailable", async () => {
    process.env.LOCAL_LLM_BASE_URL = "http://127.0.0.1:11434";

    postMock
      .mockRejectedValueOnce({
        isAxiosError: true,
        message: "Request failed with status code 404",
        response: { data: { error: "Not Found" } },
      })
      .mockResolvedValueOnce({
        data: {
          choices: [{ message: { content: "hello from compatibility endpoint" } }],
        },
      });

    const { localChatCompletion } = await import("../src/services/localLlm.js");
    const result = await localChatCompletion({
      messages: [{ role: "user", content: "ping" }],
    });

    expect(postMock).toHaveBeenCalledTimes(2);
    expect(postMock.mock.calls[0]?.[0]).toBe("http://127.0.0.1:11434/api/chat");
    expect(postMock.mock.calls[1]?.[0]).toBe("http://127.0.0.1:11434/v1/chat/completions");
    expect(result.content).toBe("hello from compatibility endpoint");
  });

  it("uses explicit native Ollama chat endpoint without OpenAI probe", async () => {
    process.env.LOCAL_LLM_BASE_URL = "http://127.0.0.1:11434/api/chat";

    postMock.mockResolvedValueOnce({
      data: {
        message: { role: "assistant", content: "explicit ollama endpoint works" },
      },
    });

    const { localChatCompletion } = await import("../src/services/localLlm.js");
    const result = await localChatCompletion({
      messages: [{ role: "user", content: "ping" }],
    });

    expect(postMock).toHaveBeenCalledTimes(1);
    expect(postMock.mock.calls[0]?.[0]).toBe("http://127.0.0.1:11434/api/chat");
    expect(postMock.mock.calls[0]?.[1]).toMatchObject({ think: false });
    expect(result.content).toBe("explicit ollama endpoint works");
  });
});
