import { beforeEach, describe, expect, it, vi } from "vitest";

describe("article variant Turkish local LLM integration", () => {
  beforeEach(() => {
    vi.resetModules();
    process.env.LLM_PROVIDER = "none";
    process.env.LOCAL_LLM_BASE_URL = "http://127.0.0.1:8081";
    process.env.LOCAL_LLM_MODEL = "Turkish-Gemma-9b-T1";
    delete process.env.OPENAI_API_KEY;
    delete process.env.HUGGINGFACE_API_KEY;
  });

  it("uses local_llm first for Turkish target and enforces structured output with source URL", async () => {
    const localCompletionMock = vi.fn().mockResolvedValue({
      endpointUrl: "http://127.0.0.1:8081",
      model: "Turkish-Gemma-9b-T1",
      durationMs: 42,
      request: {},
      response: {},
      content: JSON.stringify({
        title: "Günlük EV Notu",
        summary: [
          "- Batarya tarafında önemli bir üretim güncellemesi var.",
          "- SDV katmanında yazılım optimizasyonu dikkat çekiyor.",
          "- Maliyet ve verimlilik etkisi filolarda daha belirgin olabilir.",
          "- Şarj altyapısı uyumu operasyonel planları etkileyebilir.",
          "Neden önemli? Bu gelişme EV ölçeklenmesini etkiler. Yazılım odaklı yol haritalarını da değiştirir.",
          "Kaynak: https://example.com/news/ev-1",
        ].join("\n"),
      }),
      reasoning: null,
    });

    vi.doMock("../src/services/localLlm.js", () => ({
      localChatCompletion: localCompletionMock,
    }));

    const { generateArticleVariant } = await import("../src/services/articleVariants.js");

    const result = await generateArticleVariant({
      article: {
        id: 999,
        sourceId: 1,
        rawItemId: null,
        title: "Battery and SDV update",
        url: "https://example.com/news/ev-1",
        normalizedUrl: "https://example.com/news/ev-1",
        canonicalDomain: "example.com",
        publishedAt: new Date("2026-02-17T00:00:00.000Z"),
        author: null,
        summary: "Summary",
        fullText: "Full text",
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
        createdAt: new Date("2026-02-17T00:00:00.000Z"),
        updatedAt: new Date("2026-02-17T00:00:00.000Z"),
      } as any,
      sourceLanguage: "en",
      targetLanguage: "tr",
      tone: "playful",
      contextLevel: "turkish,standard,automotive,ev",
    });

    expect(result.provider).toBe("local_llm");
    expect(localCompletionMock).toHaveBeenCalledTimes(2);
    const calledPrompt = localCompletionMock.mock.calls[0][0]?.messages?.[0]?.content || "";
    expect(String(calledPrompt)).toContain("Rewrite this article for a Turkish daily EV briefing in a playful and teaching in depth but professional tone.");
    const revisionPrompt = localCompletionMock.mock.calls[1][0]?.messages?.[0]?.content || "";
    expect(String(revisionPrompt)).toContain("final evidence editor");
    expect(result.response.rewrite_passes).toBe(2);
    expect(result.output.title).toContain("Günlük EV");
    expect(result.output.summary).toContain("Kaynak: https://example.com/news/ev-1");
  });
});
