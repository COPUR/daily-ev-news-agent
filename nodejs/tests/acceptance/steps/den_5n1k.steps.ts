import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { After, Given, Then, When } from "@cucumber/cucumber";
import type { AddressInfo } from "node:net";

interface FiveN1kStepWorld {
  fixtureItems?: Array<{ title: string; url: string; summary: string; publishedAt: string; sourceName: string }>;
  localOllamaServer?: Server;
  localOllamaBaseUrl?: string;
  rewriteResult?: any;
  rewriteError?: Error | null;
}

const VALID_OLLAMA_FIXTURE_PAYLOAD = {
  title: "Fransa evet diyecek: Tesla Destekli Sürüş AB oylamasına gidiyor",
  summary: [
    "- Hollanda RDW, 10 Nisan 2026'da AB 2018/858 madde 39 kapsamında geçici istisna onayı verdi.",
    "- Kasım 2026 güncellemelerinde HW4 araçlarda hız payı yüzde 50'den yüzde 10'a çekildi.",
    "- Fransa 4 Aralık 2026'da 15 Aralık 2026 TCMV oylamasında evet oyu vereceğini açıkladı.",
    "- Kabul için 27 üyeden 15'i ve AB nüfusunun yüzde 65'i gerekiyor.",
    "Neden önemli? 15 Aralık 2026 oylaması geçici ulusal onayın Birlik genelinde tanınıp tanınmayacağını belirleyecek.",
    "Kaynak: https://www.rdw.nl/over-rdw/nieuws/2026/tesla-rijhulpsysteem-krijgt-update",
  ].join("\n"),
  five_w: {
    ne: "Tesla FSD (Denetimli), Avrupa'da Tesla Destekli Sürüş adıyla otonom değil sürücü destek sistemi olarak sunuluyor.",
    nerede: "Hollanda ve onayı tanıyan 12 Avrupa ülkesinde onaylı; Almanya, Fransa ve İspanya'da henüz yok.",
    ne_zaman: "RDW geçici onayı 10 Nisan 2026, Fransa açıklaması 4 Aralık 2026, TCMV oylaması 15 Aralık 2026.",
    nasil: "HW4 ve üzeri araçlara kablosuz güncellemeyle iletiliyor; 130 km/s üzerinde eller direksiyonda kalıyor.",
    neden: "Mevcut AB tip onayının kapsamadığı yenilikler için madde 39 istisna süreci işletiliyor.",
    kim: "RDW onayladı, Tesla güncellemeyi yayımladı, Fransa Ulaştırma Bakanlığı ve üye devletler oylamaya gidiyor.",
  },
  turkiye: "Türkiye bu 12 ülke arasında değil; kaynaklar Türkiye için bir onay tarihi veya TOGG bağlantısı vermiyor.",
  script: [
    {
      slide: "vote",
      text: "Fransa, 4 Aralık 2026'da yapılacak 15 Aralık 2026 Avrupa Birliği oylamasında Tesla Destekli Sürüş için evet oyu vereceğini açıkladı.",
    },
    {
      slide: "approval",
      text: "Hollanda RDW kurumu 10 Nisan 2026 tarihinde geçici onay verdi ve güncelleme donanım sürümü dört araçlara iletiliyor.",
    },
    {
      slide: "changes",
      text: "Kasım 2026 ayında hız payı yüzde 50 seviyesinden yüzde 10 düzeyine indirildi ve dikkat uyarıları öne alındı.",
    },
    {
      slide: "threshold",
      text: "Birlik genelinde onay çıkması için 27 üyeden en az 15 ülke ve nüfusun yüzde 65 oranı gerekiyor.",
    },
    {
      slide: "turkiye",
      text: "Türkiye onaylı 12 ülke arasında yer almıyor ve incelenen kaynaklarda Türkiye için bir onay takvimi bulunmuyor.",
    },
  ],
};

async function startFixtureOllamaServer(payload: unknown): Promise<{ server: Server; baseUrl: string }> {
  const server = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          model: "qwen3.8:latest",
          message: { role: "assistant", content: JSON.stringify(payload) },
          done: true,
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

function loopbackHttpGateway(baseUrl: string) {
  return {
    runChat: async (request: any) => {
      const startedAt = Date.now();
      const res = await fetch(`${baseUrl}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: request.model, messages: request.messages, stream: false }),
      });
      const data = (await res.json()) as { model?: string; message?: { content?: string } };
      return {
        provider: request.provider,
        endpointUrl: `${baseUrl}/api/chat`,
        model: String(data.model || request.model || "qwen3.8:latest"),
        durationMs: Date.now() - startedAt,
        request,
        response: data,
        content: String(data.message?.content || ""),
        reasoning: null,
      };
    },
  };
}

After(async function (this: FiveN1kStepWorld) {
  if (this.localOllamaServer) {
    await new Promise<void>((resolve) => this.localOllamaServer?.close(() => resolve()));
    this.localOllamaServer = undefined;
  }
});

Given(/^the 2026-12-07 RDW \/ France \/ ETSC fixture items$/, async function (this: FiveN1kStepWorld) {
  this.fixtureItems = [
    {
      title: "Tesla rijhulpsysteem krijgt update en tijdelijke RDW goedkeuring",
      url: "https://www.rdw.nl/over-rdw/nieuws/2026/tesla-rijhulpsysteem-krijgt-update",
      summary:
        "RDW verleende op 10 april 2026 en op 3 en 16 november 2026 updates onder artikel 39 van EU 2018/858 voor HW4 voertuigen tot 130 km/u.",
      publishedAt: "2026-11-16T09:00:00Z",
      sourceName: "RDW Nieuws",
    },
    {
      title: "La France soutiendra la demande europeenne le 15 decembre 2026",
      url: "https://www.ecologie.gouv.fr/actualites/tesla-assisted-driving-vote-tcmv",
      summary:
        "4 decembre 2026: la France votera oui le 15 decembre 2026 (majorite 15 sur 27 et 65 pour cent). Non approuve en Allemagne, France ou Espagne.",
      publishedAt: "2026-12-04T12:00:00Z",
      sourceName: "ecologie.gouv.fr",
    },
    {
      title: "ETSC briefing on Driver Assistance exemption across 12 European countries",
      url: "https://etsc.eu/ev-driver-assistance-exemption-2026-12-01/",
      summary:
        "1 December 2026: speed allowance reduced from 50 percent to 10 percent across 12 countries; Turkey has no approval.",
      publishedAt: "2026-12-01T10:00:00Z",
      sourceName: "ETSC",
    },
  ];
});

When("the 5N1K rewrite stage runs against a free local Ollama model", async function (this: FiveN1kStepWorld) {
  this.rewriteError = null;
  const started = await startFixtureOllamaServer(VALID_OLLAMA_FIXTURE_PAYLOAD);
  this.localOllamaServer = started.server;
  this.localOllamaBaseUrl = started.baseUrl;

  const mod = await import("../../../src/services/fiveN1kRewrite/index.js");
  this.rewriteResult = await mod.rewriteStoryWith5n1k(
    {
      items: this.fixtureItems ?? [],
      primaryUrl: "https://www.rdw.nl/over-rdw/nieuws/2026/tesla-rijhulpsysteem-krijgt-update",
    },
    {
      ollamaBaseUrl: started.baseUrl,
      ollamaModel: "qwen3.8:latest",
      llmGateway: loopbackHttpGateway(started.baseUrl),
    },
  );
});

When("the local Ollama model returns an invented Turkish approval claim", async function (this: FiveN1kStepWorld) {
  this.rewriteError = null;
  const badPayload = {
    ...VALID_OLLAMA_FIXTURE_PAYLOAD,
    turkiye: "Türkiye için 2026 yılında resmi onay verildi ve TOGG yollarında aktif.",
  };
  const started = await startFixtureOllamaServer(badPayload);
  this.localOllamaServer = started.server;
  this.localOllamaBaseUrl = started.baseUrl;

  try {
    const mod = await import("../../../src/services/fiveN1kRewrite/index.js");
    await mod.rewriteStoryWith5n1k(
      {
        items: this.fixtureItems ?? [],
        primaryUrl: "https://www.rdw.nl/over-rdw/nieuws/2026/tesla-rijhulpsysteem-krijgt-update",
      },
      {
        ollamaBaseUrl: started.baseUrl,
        ollamaModel: "qwen3.8:latest",
        llmGateway: loopbackHttpGateway(started.baseUrl),
      },
    );
  } catch (error) {
    this.rewriteError = error instanceof Error ? error : new Error(String(error));
  }
});

When(
  "the 5N1K rewrite stage is configured with paid provider {string}",
  async function (this: FiveN1kStepWorld, provider: string) {
    this.rewriteError = null;
    try {
      const mod = await import("../../../src/services/fiveN1kRewrite/index.js");
      await mod.rewriteStoryWith5n1k(
        {
          items: this.fixtureItems ?? [],
          primaryUrl: "https://www.rdw.nl/over-rdw/nieuws/2026/tesla-rijhulpsysteem-krijgt-update",
        },
        {
          providerOverride: provider,
        },
      );
    } catch (error) {
      this.rewriteError = error instanceof Error ? error : new Error(String(error));
    }
  },
);

Then("the rewrite output JSON is valid with complete 5N1K fields", function (this: FiveN1kStepWorld) {
  assert.ok(this.rewriteResult, "Expected rewriteResult to be defined");
  for (const key of ["ne", "nerede", "ne_zaman", "nasil", "neden", "kim"]) {
    assert.ok(
      typeof this.rewriteResult.five_w?.[key] === "string" && this.rewriteResult.five_w[key].trim().length > 10,
      `Missing 5N1K field ${key}`,
    );
  }
  assert.equal(this.rewriteResult.templateVersion, "editorial-communication-v1");
});

Then("the Türkiye relevance close invents no local approval or TOGG claim", function (this: FiveN1kStepWorld) {
  const tr = String(this.rewriteResult?.turkiye || "");
  assert.ok(tr.includes("Türkiye"), "Expected turkiye relevance section");
  assert.match(tr, /değil|vermiyor|bulunmuyor|yer almıyor/i);
});

Then("the spoken voice script duration is between {int} and {int} seconds", function (
  this: FiveN1kStepWorld,
  minS: number,
  maxS: number,
) {
  assert.ok(Array.isArray(this.rewriteResult?.script) && this.rewriteResult.script.length >= 3);
  const dur = Number(this.rewriteResult?.estimatedDurationSeconds);
  assert.ok(dur >= minS && dur <= maxS, `Expected duration in [${minS}, ${maxS}], got ${dur}`);
});

Then("no paid LLM provider is invoked", function (this: FiveN1kStepWorld) {
  assert.equal(this.rewriteResult?.provider, "ollama");
});

Then("the 5N1K rewrite fails closed with a local-LLM-only policy error", function (this: FiveN1kStepWorld) {
  assert.ok(this.rewriteError, "Expected rewriteError when paid provider is passed");
  assert.match(this.rewriteError.message, /ollama/i);
});

Then("the 5N1K rewrite fails closed with an invented-approval error", function (this: FiveN1kStepWorld) {
  assert.ok(this.rewriteError, "Expected rewriteError when invented Turkish approval appears");
  assert.match(this.rewriteError.message, /approval|onay/i);
});
