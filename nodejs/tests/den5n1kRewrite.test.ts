import { describe, expect, it, vi } from "vitest";
import {
  Den5n1kRewriteError,
  estimateTurkishSpeechSeconds,
  readDen5n1kConfig,
  rewriteStoryWith5n1k,
} from "../src/services/fiveN1kRewrite/index.js";

const FIXTURE_ITEMS = [
  {
    title: "Tesla rijhulpsysteem krijgt tijdelijke RDW goedkeuring",
    url: "https://www.rdw.nl/over-rdw/nieuws/2026/tesla-rijhulpsysteem-krijgt-update",
    summary:
      "RDW 10 april 2026 en 3/16 november 2026: artikel 39 EU 2018/858, HW4, 130 km/u, 50% naar 10%, 12 landen.",
    publishedAt: "2026-11-16T09:00:00Z",
    sourceName: "RDW",
  },
  {
    title: "La France soutiendra la demande le 15 decembre 2026",
    url: "https://www.ecologie.gouv.fr/actualites/tesla-assisted-driving-vote-tcmv",
    summary:
      "4 decembre 2026: majorite 15 sur 27 et 65%. ETSC 1 decembre 2026. Turquie non incluse.",
    publishedAt: "2026-12-04T12:00:00Z",
    sourceName: "ecologie.gouv.fr",
  },
];

function validJsonCandidate(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    title: "Fransa evet diyecek: Tesla Destekli Sürüş AB oylamasına gidiyor",
    summary: [
      "- Hollanda RDW, 10 Nisan 2026'da madde 39 kapsamında geçici onay verdi.",
      "- Kasım güncellemeleriyle HW4 araçlarda hız payı yüzde 50'den yüzde 10'a çekildi.",
      "- Fransa 4 Aralık 2026'da 15 Aralık oylamasında evet oyu vereceğini açıkladı.",
      "- Nitelikli çoğunluk için 27 üyeden 15'i ve nüfusun yüzde 65'i gerekiyor.",
      "Neden önemli? 15 Aralık kararı geçici ulusal onayın Birlik genelinde tanınıp tanınmayacağını belirleyecek.",
      "Kaynak: https://www.rdw.nl/over-rdw/nieuws/2026/tesla-rijhulpsysteem-krijgt-update",
    ].join("\n"),
    five_w: {
      ne: "Tesla Destekli Sürüş otonom değil, sürücünün sorumlu kaldığı gelişmiş sürücü destek sistemidir.",
      nerede: "Hollanda ve tanıyan 12 Avrupa ülkesinde geçerli; Almanya ve Fransa henüz beklemede.",
      ne_zaman: "RDW 10 Nisan 2026, Fransa 4 Aralık 2026, AB TCMV oylaması 15 Aralık 2026.",
      nasil: "HW4 araçlara kablosuz güncelleme ile gelir, 130 km/s üzerinde eller direksiyondadır.",
      neden: "Mevcut AB kurallarının kapsamadığı yenilikler için istisna süreci işletiliyor.",
      kim: "RDW onayladı, Tesla güncelledi, Fransa Ulaştırma Bakanlığı destek açıkladı.",
    },
    turkiye: "Türkiye bu 12 ülke arasında değil; kaynaklar Türkiye için bir onay tarihi vermiyor.",
    script: [
      {
        slide: "vote",
        text: "Fransa, dört Aralık tarihinde on beş Aralık Avrupa Birliği oylamasında Tesla Destekli Sürüş için evet oyu vereceğini açıkladı.",
      },
      {
        slide: "approval",
        text: "Hollanda kurumu on Nisan tarihinde geçici onay verdi ve güncelleme donanım sürümü dört araçlara iletiliyor.",
      },
      {
        slide: "threshold",
        text: "Birlik genelinde karar için yirmi yedi üyeden en az on beş ülke ve nüfusun yüzde altmış beşi gerekiyor.",
      },
      {
        slide: "turkiye",
        text: "Türkiye onaylı ülkeler arasında bulunmuyor ve kaynaklarda Türkiye için bir takvim yer almıyor.",
      },
    ],
    ...overrides,
  });
}

describe("DEN-98 local-LLM (Ollama only) 5N1K Turkish rewrite stage", () => {
  it("reads Twelve-Factor env overrides for script duration, model, and anonymity forbidden terms", () => {
    const cfg = readDen5n1kConfig({
      OLLAMA_MODEL: "qwen3.8:32b",
      OLLAMA_BASE_URL: "http://127.0.0.1:11434",
      DEN_VIDEO_MEDIA__STORY_PIPELINE__SCRIPT_5N1K__MIN_DURATION_S: "18",
      DEN_VIDEO_MEDIA__STORY_PIPELINE__SCRIPT_5N1K__MAX_DURATION_S: "42",
      DEN_VIDEO_EDITORIAL__CONFIG__ANONYMITY__FORBIDDEN_TERMS: "REDACT_ALIAS_TERM,INTERNAL_HANDLE",
    });

    expect(cfg.provider).toBe("ollama");
    expect(cfg.ollamaModel).toBe("qwen3.8:32b");
    expect(cfg.minDurationSeconds).toBe(18);
    expect(cfg.maxDurationSeconds).toBe(42);
    expect(cfg.forbiddenTerms).toContain("REDACT_ALIAS_TERM");
    expect(cfg.forbiddenTerms).toContain("INTERNAL_HANDLE");
  });

  it("rewrites RDW/France/ETSC fixture via free Ollama only and produces grounded 5N1K + 15-45s script", async () => {
    const runChat = vi.fn().mockResolvedValue({
      provider: "ollama",
      endpointUrl: "http://127.0.0.1:11434/api/chat",
      model: "qwen3.8:latest",
      durationMs: 120,
      request: {},
      response: {},
      content: validJsonCandidate(),
      reasoning: null,
    });

    const result = await rewriteStoryWith5n1k(
      {
        items: FIXTURE_ITEMS,
        primaryUrl: FIXTURE_ITEMS[0].url,
      },
      {
        llmGateway: { runChat } as any,
        env: { OLLAMA_MODEL: "qwen3.8:latest", OLLAMA_BASE_URL: "http://127.0.0.1:11434" },
      },
    );

    expect(runChat).toHaveBeenCalledTimes(1);
    expect(runChat.mock.calls[0][0].provider).toBe("ollama");
    expect(runChat.mock.calls[0][0].format).toBe("json");
    expect(runChat.mock.calls[0][0].thinking).toBe(false);
    expect(result.provider).toBe("ollama");
    expect(result.templateVersion).toBe("editorial-communication-v1");
    expect(result.five_w.kim).toContain("RDW");
    expect(result.turkiye).toMatch(/Türkiye.*değil/i);
    expect(result.estimatedDurationSeconds).toBeGreaterThanOrEqual(15);
    expect(result.estimatedDurationSeconds).toBeLessThanOrEqual(45);
  });

  it("rejects any paid LLM provider with zero paid API calls", async () => {
    const runChat = vi.fn();
    await expect(
      rewriteStoryWith5n1k(
        { items: FIXTURE_ITEMS, primaryUrl: FIXTURE_ITEMS[0].url },
        { llmGateway: { runChat } as any, providerOverride: "openai" },
      ),
    ).rejects.toThrow(Den5n1kRewriteError);
    expect(runChat).not.toHaveBeenCalled();
  });

  it("rejects invented Turkish approvals, invented numbers, incomplete 5N1K, forbidden anonymity terms, and out-of-window script durations", async () => {
    const baseDeps = (payload: string) => ({
      llmGateway: {
        runChat: vi.fn().mockResolvedValue({
          provider: "ollama",
          endpointUrl: "http://127.0.0.1:11434/api/chat",
          model: "qwen3.8:latest",
          durationMs: 50,
          request: {},
          response: {},
          content: payload,
          reasoning: null,
        }),
      } as any,
      env: {
        OLLAMA_BASE_URL: "http://127.0.0.1:11434",
        DEN_EDITORIAL_ANONYMITY_FORBIDDEN_TERMS: "REDACT_ALIAS_TERM",
      },
    });

    await expect(
      rewriteStoryWith5n1k(
        { items: FIXTURE_ITEMS, primaryUrl: FIXTURE_ITEMS[0].url },
        baseDeps(validJsonCandidate({ turkiye: "Türkiye'de 2026 yılında resmi onay verildi ve TOGG ile çalışacak." })),
      ),
    ).rejects.toThrow(/turkiye.*approval|Turkish regulatory approval/i);

    await expect(
      rewriteStoryWith5n1k(
        { items: FIXTURE_ITEMS, primaryUrl: FIXTURE_ITEMS[0].url },
        baseDeps(validJsonCandidate({ summary: validJsonCandidate() + " 999 km menzil" })),
      ),
    ).rejects.toThrow(Den5n1kRewriteError);

    await expect(
      rewriteStoryWith5n1k(
        { items: FIXTURE_ITEMS, primaryUrl: FIXTURE_ITEMS[0].url },
        baseDeps(
          validJsonCandidate({
            five_w: { ne: "a", nerede: "b", ne_zaman: "c", nasil: "d", neden: "e", kim: "" },
          }),
        ),
      ),
    ).rejects.toThrow(/five_w|kim/i);

    await expect(
      rewriteStoryWith5n1k(
        { items: FIXTURE_ITEMS, primaryUrl: FIXTURE_ITEMS[0].url },
        baseDeps(validJsonCandidate({ turkiye: "Türkiye için REDACT_ALIAS_TERM notu eklendi." })),
      ),
    ).rejects.toThrow(/anonymity|forbidden/i);

    expect(estimateTurkishSpeechSeconds([{ slide: "only", text: "Kısa test." }])).toBeLessThan(15);
    await expect(
      rewriteStoryWith5n1k(
        { items: FIXTURE_ITEMS, primaryUrl: FIXTURE_ITEMS[0].url },
        baseDeps(validJsonCandidate({ script: [{ slide: "only", text: "Kısa cümle." }] })),
      ),
    ).rejects.toThrow(/15.*45|duration/i);

    await expect(
      rewriteStoryWith5n1k(
        { items: FIXTURE_ITEMS, primaryUrl: FIXTURE_ITEMS[0].url },
        baseDeps("```json\n{}\n```"),
      ),
    ).rejects.toThrow(/markdown fences/i);

    await expect(
      rewriteStoryWith5n1k(
        { items: FIXTURE_ITEMS, primaryUrl: FIXTURE_ITEMS[0].url },
        baseDeps("{not valid json"),
      ),
    ).rejects.toThrow(/not valid JSON/i);

    await expect(
      rewriteStoryWith5n1k(
        { items: FIXTURE_ITEMS, primaryUrl: FIXTURE_ITEMS[0].url },
        baseDeps(validJsonCandidate({ title: "Ben kendi arabamda test ettim" })),
      ),
    ).rejects.toThrow(/first-person/i);

    await expect(
      rewriteStoryWith5n1k(
        { items: FIXTURE_ITEMS, primaryUrl: FIXTURE_ITEMS[0].url },
        baseDeps(validJsonCandidate({ title: "Kaçırmayın devrim niteliğinde!!" })),
      ),
    ).rejects.toThrow(/promo hype/i);

    await expect(
      rewriteStoryWith5n1k({ items: [] }, { env: {} }),
    ).rejects.toThrow(/evidence item is required/i);

    const jsonEnvCfg = readDen5n1kConfig({
      DEN_EDITORIAL_ANONYMITY_FORBIDDEN_TERMS: '["ALIAS_ONE","ALIAS_TWO"]',
    });
    expect(jsonEnvCfg.forbiddenTerms).toEqual(["ALIAS_ONE", "ALIAS_TWO"]);
  });
});
