import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileMediaRunStore } from "../src/infrastructure/mediaPipeline/fileRunStore.js";
import { HttpMediaStageWorker } from "../src/infrastructure/mediaPipeline/httpWorker.js";
import {
  MediaPipelineService,
  resolveMediaPipelineSettingsFromEnv,
  validateMediaPipelineSettings,
  buildTwoSpeakerDialoguePrompt,
  fitDialogueTimelineDuration,
  validateEditorialDialogueSettings,
  validateTwoSpeakerDialogueTurns,
  type MediaStageWorker,
} from "../src/services/mediaPipeline/index.js";

const ENV_KEYS = [
  "DEN_VIDEO_EDITORIAL__STORY_PIPELINE__DIALOGUE__ENABLED",
  "DEN_VIDEO_EDITORIAL__STORY_PIPELINE__DIALOGUE__MAX_TURNS",
  "DEN_VIDEO_EDITORIAL__STORY_PIPELINE__DIALOGUE__MAX_QUESTION_WORDS",
  "DEN_VIDEO_EDITORIAL__STORY_PIPELINE__DIALOGUE__DROP_OPTIONAL_PAIRS_TO_FIT",
  "DEN_VIDEO_EDITORIAL__STORY_PIPELINE__DIALOGUE__MIN_TURN_GAP_MS",
  "DEN_EDITORIAL_ANONYMITY_FORBIDDEN_TERMS",
] as const;

const savedEnv: Record<string, string | undefined> = {};
const tempDirs: string[] = [];

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function buildSampleTurns() {
  return [
    {
      role: "questioner",
      theme: "charging_grid",
      text: "Avrupa'da hangi yeni EV şarj kuralı çıktı?",
      head: "AB Yeni Kural",
      sub: "Zorunlu hızlı şarj ağı",
      optional: false,
      durationS: 3.5,
    },
    {
      role: "anchor",
      theme: "charging_grid",
      text: "Avrupa Birliği yeni hızlı şarj altyapı yönetmeliğini Brüksel'de dün onayladı; amaç menzil kaygısını azaltmak ve her 60 km'de istasyon kurmak.",
      head: "60 km'de Bir İstasyon",
      sub: "AB Komisyonu & Operatörler",
      optional: false,
      fiveN1k: ["ne", "kim", "nerede", "ne_zaman", "neden", "nasil"],
      durationS: 14.5,
    },
    {
      role: "questioner",
      theme: "ev_policy",
      text: "Türkiye için ek maliyet doğuracak mı?",
      head: "Maliyet Etkisi",
      sub: "Üretici uyumu",
      optional: false,
      durationS: 3.0,
    },
    {
      role: "anchor",
      theme: "ev_policy",
      text: "İhracatçı markalar 2026 itibarıyla tip onay yazılımlarını güncelleyerek standartlara uyum sağlayacak.",
      head: "2026 Uyumu",
      sub: "Yazılım ve soket standardı",
      optional: false,
      fiveN1k: ["ne_zaman", "nasil"],
      durationS: 16.0,
    },
    {
      role: "questioner",
      theme: "ev_market",
      text: "Tüketiciler bu değişimi fiyatlarda hisseder mi?",
      head: "Fiyat Etkisi",
      sub: "Opsiyonel detay",
      optional: true,
      durationS: 3.5,
    },
    {
      role: "anchor",
      theme: "ev_market",
      text: "Uzmanlar rekabet sayesinde kWh tarife artışının sınırlı kalacağını öngörüyor.",
      head: "Tarife Dengesi",
      sub: "Rekabet etkisi",
      optional: true,
      fiveN1k: ["neden"],
      durationS: 10.5,
    },
  ];
}

describe("DEN-102 two-speaker 5N1K dialogue script stage & timeline fit", () => {
  it("validates editorial.story_pipeline.dialogue schema, defaults (two_speaker_qa, female_clone, male_clone), and bounded env overrides", () => {
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
    process.env.DEN_VIDEO_EDITORIAL__STORY_PIPELINE__DIALOGUE__MAX_QUESTION_WORDS = "8";
    process.env.DEN_VIDEO_EDITORIAL__STORY_PIPELINE__DIALOGUE__MAX_TURNS = "10";
    process.env.DEN_VIDEO_EDITORIAL__STORY_PIPELINE__DIALOGUE__DROP_OPTIONAL_PAIRS_TO_FIT = "true";

    const settings = resolveMediaPipelineSettingsFromEnv(process.env);
    const dialogue = validateEditorialDialogueSettings(
      settings.domains.editorial.screens.story_pipeline.features.dialogue,
    );

    expect(dialogue).toEqual({
      enabled: true,
      format: "two_speaker_qa",
      roles: { anchor: "female_clone", questioner: "male_clone" },
      turn_order: ["questioner", "anchor"],
      max_turns: 10,
      max_question_words: 8,
      drop_optional_pairs_to_fit: true,
      min_turn_gap_ms: 160,
    });

    expect(() =>
      validateEditorialDialogueSettings({
        ...dialogue,
        roles: { anchor: "male_clone", questioner: "female_clone" },
      }),
    ).toThrow(/anchor/i);
    expect(() =>
      validateEditorialDialogueSettings({
        ...dialogue,
        max_question_words: 2,
      }),
    ).toThrow(/max_question_words/i);
  });

  it("rejects out-of-range dialogue settings inside validateMediaPipelineSettings", () => {
    const broken = resolveMediaPipelineSettingsFromEnv({});
    broken.domains.editorial.screens.story_pipeline.features.dialogue = {
      enabled: true,
      format: "free_form",
      roles: { anchor: "female_clone", questioner: "male_clone" },
      turn_order: ["questioner", "anchor"],
      max_turns: 12,
      max_question_words: 8,
      drop_optional_pairs_to_fit: true,
    };
    expect(() => validateMediaPipelineSettings(broken)).toThrow(/two_speaker_qa/i);
  });

  it("rejects stories with fewer than 2 sources and enforces alternating questioner -> anchor turn order", () => {
    const turns = buildSampleTurns();
    expect(() =>
      validateTwoSpeakerDialogueTurns(turns, { sources: ["https://source-1.example.com"] }),
    ).toThrow(/2 sources/i);

    const swapped = [turns[1], turns[0]];
    expect(() =>
      validateTwoSpeakerDialogueTurns(swapped, {
        sources: ["https://source-1.example.com", "https://source-2.example.com"],
      }),
    ).toThrow(/questioner.*anchor|turn_order/i);
  });

  it("enforces max_question_words <= 8 on questioner turns and full 6-dimension 5N1K anchor coverage", () => {
    const tooLongQuestion = buildSampleTurns();
    tooLongQuestion[0].text = "Bu soru tam olarak dokuz kelimeden oluşuyor değil mi?";
    expect(() =>
      validateTwoSpeakerDialogueTurns(tooLongQuestion, {
        sources: ["https://a.example.com", "https://b.example.com"],
        maxQuestionWords: 8,
      }),
    ).toThrow(/8 words|max_question_words/i);

    const missingNeden = buildSampleTurns().slice(0, 2);
    missingNeden[1].fiveN1k = ["ne", "kim", "nerede", "ne_zaman", "nasil"];
    expect(() =>
      validateTwoSpeakerDialogueTurns(missingNeden, {
        sources: ["https://a.example.com", "https://b.example.com"],
      }),
    ).toThrow(/5n1k|neden/i);
  });

  it("rejects any turn containing an editorial anonymity forbidden term in text, head, or sub", () => {
    const leaked = buildSampleTurns();
    leaked[1].sub = "Kaynak gizli_personel üzerinden doğrulandı";
    expect(() =>
      validateTwoSpeakerDialogueTurns(leaked, {
        sources: ["https://a.example.com", "https://b.example.com"],
        forbiddenTerms: ["gizli_personel"],
      }),
    ).toThrow(/anonymity/i);
  });

  it("fits 52s synthesized timeline into 45s hard cap by dropping optional Q/A pairs first, keeping gaps >= 160ms and atempo <= 1.03", () => {
    // Total speech: 3.5+14.5 + 3.0+16.0 + 3.5+10.5 = 51.0s; 5 default gaps * 0.20s = 1.0s => 52.0s > 45s.
    // Dropping optional pair (3.5 + 10.5 = 14.0s) leaves 37.0s speech + 3 gaps * 0.25s = 37.75s <= 45s, atempo = 1.0!
    const turns = buildSampleTurns();
    const fit = fitDialogueTimelineDuration(turns, {
      hardCapS: 45,
      minGapMs: 160,
      initialGapMs: 200,
      maxAtempo: 1.03,
      dropOptionalPairsToFit: true,
    });

    expect(fit.droppedPairIndices).toEqual([2]);
    expect(fit.keptTurns).toHaveLength(4);
    expect(fit.turnGapMs).toBeGreaterThanOrEqual(160);
    expect(fit.atempo).toBeLessThanOrEqual(1.03);
    expect(fit.totalDurationS).toBeLessThanOrEqual(45);

    // When non-optional speech slightly exceeds 45s (e.g. 44.8s speech + 0.6s gaps = 45.4s),
    // shrinks gaps to >= 160ms first (0.48s gaps) and uses atempo <= 1.03 without exceeding cap.
    const coreNearCap = [
      { ...turns[0], durationS: 4.0 },
      { ...turns[1], durationS: 18.8 },
      { ...turns[2], durationS: 4.0 },
      { ...turns[3], durationS: 18.2 },
    ];
    const tightFit = fitDialogueTimelineDuration(coreNearCap, {
      hardCapS: 45,
      minGapMs: 160,
      initialGapMs: 250,
      maxAtempo: 1.03,
      dropOptionalPairsToFit: true,
    });
    expect(tightFit.turnGapMs).toBeGreaterThanOrEqual(160);
    expect(tightFit.atempo).toBeGreaterThan(1);
    expect(tightFit.atempo).toBeLessThanOrEqual(1.03);
    expect(tightFit.totalDurationS).toBeLessThanOrEqual(45);

    // Fails closed if exceeding maxAtempo 1.03
    const overCapCore = coreNearCap.map((t) => ({ ...t, durationS: t.durationS + 2.0 }));
    expect(() =>
      fitDialogueTimelineDuration(overCapCore, {
        hardCapS: 45,
        minGapMs: 160,
        maxAtempo: 1.03,
        dropOptionalPairsToFit: true,
      }),
    ).toThrow(/1\.03|atempo|duration/i);
  });

  it("integrates MediaPipelineService, dialoguePrompt over real HTTP HttpMediaStageWorker & audio_qa timeline fit", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "den-102-svc-"));
    tempDirs.push(dir);
    savedEnv.DEN_EDITORIAL_ANONYMITY_FORBIDDEN_TERMS = process.env.DEN_EDITORIAL_ANONYMITY_FORBIDDEN_TERMS;
    process.env.DEN_EDITORIAL_ANONYMITY_FORBIDDEN_TERMS = "yasak_kaynak";

    const settings = resolveMediaPipelineSettingsFromEnv(process.env);
    const turns = buildSampleTurns();
    const seenPayloads: Array<{ stage: string; body: Record<string, unknown> }> = [];
    const server = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => {
        raw += chunk;
      });
      req.on("end", () => {
        const parsed = JSON.parse(raw || "{}") as Record<string, unknown>;
        const stageName = (req.url || "").replace(/^\/stages\//, "");
        seenPayloads.push({ stage: stageName, body: parsed });
        const output =
          stageName === "script_dialogue" || stageName === "tts_two_speaker"
            ? { turns }
            : stageName === "render_9x16"
              ? { output_path: "/tmp/den-102.mp4" }
              : { ok: true };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ output }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      const httpWorker = new HttpMediaStageWorker({ baseUrl, timeoutMs: 5000 });
      const service = new MediaPipelineService(new FileMediaRunStore(path.join(dir, "runs")), httpWorker);

      const promptPreview = buildTwoSpeakerDialoguePrompt(
        validateEditorialDialogueSettings(settings.domains.editorial.screens.story_pipeline.features.dialogue),
      );
      expect(promptPreview).toContain("female_clone");
      expect(promptPreview).toContain("male_clone");

      const run = await service.start({
        trigger: "api",
        seed: "den-102-ev-grid",
        workDir: dir,
        settings,
        dialogueSources: ["https://source-1.example.com", "https://source-2.example.com"],
      });

      expect(run.status).toBe("awaiting_approval");
      const scriptPayload = seenPayloads.find((p) => p.stage === "script_dialogue")?.body;
      expect(typeof scriptPayload?.dialoguePrompt).toBe("string");
      expect(String(scriptPayload?.dialoguePrompt)).toContain("two_speaker_qa");
      expect(
        (scriptPayload?.settings as { domains: { editorial: { screens: { story_pipeline: { features: { dialogue: { roles: Record<string, string> } } } } } } })
          ?.domains.editorial.screens.story_pipeline.features.dialogue.roles,
      ).toEqual({
        anchor: "female_clone",
        questioner: "male_clone",
      });

      const audioQaStage = run.stages.find((s) => s.name === "audio_qa");
      expect(audioQaStage?.status).toBe("success");
      expect((audioQaStage?.output?.timeline_fit as { droppedPairIndices: number[] })?.droppedPairIndices).toEqual([2]);

      // Worker violating question word limit fails the run at script_dialogue
      const badWorker: MediaStageWorker = {
        async run(stage) {
          if (stage === "script_dialogue") {
            const invalidTurns = buildSampleTurns();
            invalidTurns[0].text = "Bu soru sekiz kelimeden çok daha uzun bir sorudur değil mi?";
            return { turns: invalidTurns };
          }
          return { ok: true };
        },
      };
      const failingService = new MediaPipelineService(new FileMediaRunStore(path.join(dir, "runs-bad")), badWorker);
      const failedRun = await failingService.start({
        trigger: "api",
        seed: "den-102-invalid",
        workDir: dir,
        settings,
        dialogueSources: ["https://source-1.example.com", "https://source-2.example.com"],
      });
      expect(failedRun.status).toBe("failed");
      expect(failedRun.stages.find((s) => s.name === "script_dialogue")?.error).toMatch(/8 words|max_question_words/i);

      // Insufficient sources fails closed before invoking worker
      const lowSourceRun = await failingService.start({
        trigger: "api",
        seed: "den-102-one-src",
        workDir: dir,
        settings,
        dialogueSources: ["https://only-one.example.com"],
      });
      expect(lowSourceRun.status).toBe("failed");
      expect(lowSourceRun.stages.find((s) => s.name === "script_dialogue")?.error).toMatch(/2 sources/i);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("covers edge bounds for config env vars, turn structure, unknown 5N1K dimensions, and duration fit failures", () => {
    expect(() =>
      resolveMediaPipelineSettingsFromEnv({
        DEN_VIDEO_EDITORIAL__STORY_PIPELINE__DIALOGUE__MAX_TURNS: "5",
      }),
    ).toThrow(/even/i);
    expect(() =>
      validateEditorialDialogueSettings({
        enabled: "yes" as unknown as boolean,
        format: "two_speaker_qa",
        roles: { anchor: "female_clone", questioner: "male_clone" },
        turn_order: ["questioner", "anchor"],
        max_turns: 12,
      }),
    ).toThrow(/enabled/i);
    expect(() =>
      validateEditorialDialogueSettings({
        enabled: true,
        format: "two_speaker_qa",
        roles: { anchor: "female_clone", questioner: "female_clone" },
        turn_order: ["questioner", "anchor"],
        max_turns: 12,
      }),
    ).toThrow(/questioner/i);
    expect(() =>
      validateEditorialDialogueSettings({
        enabled: true,
        format: "two_speaker_qa",
        roles: { anchor: "female_clone", questioner: "male_clone" },
        turn_order: ["anchor", "questioner"],
        max_turns: 12,
      }),
    ).toThrow(/turn_order/i);
    expect(() =>
      validateEditorialDialogueSettings({
        enabled: true,
        format: "two_speaker_qa",
        roles: { anchor: "female_clone", questioner: "male_clone" },
        turn_order: ["questioner", "anchor"],
        max_turns: 9,
      }),
    ).toThrow(/even/i);
    expect(() =>
      validateTwoSpeakerDialogueTurns([{ role: "questioner", theme: "t", text: "ok", head: "h", sub: "s", optional: false }], {
        sources: ["https://a.example.com", "https://b.example.com"],
      }),
    ).toThrow(/even count/i);

    const turns = buildSampleTurns();
    turns[1].fiveN1k = ["unknown_dim" as never];
    expect(() =>
      validateTwoSpeakerDialogueTurns(turns, {
        sources: ["https://a.example.com", "https://b.example.com"],
      }),
    ).toThrow(/5N1K/i);

    expect(() => fitDialogueTimelineDuration([{ role: "questioner" }])).toThrow(/even|pair/i);
    expect(() =>
      fitDialogueTimelineDuration([
        { role: "questioner", durationS: 2 },
        { role: "anchor" },
      ]),
    ).toThrow(/durationS/i);

    const disabledSettings = resolveMediaPipelineSettingsFromEnv({
      DEN_VIDEO_EDITORIAL__STORY_PIPELINE__DIALOGUE__ENABLED: "false",
    });
    expect(disabledSettings.domains.editorial.screens.story_pipeline.features.dialogue.enabled).toBe(false);
    expect(() =>
      validateTwoSpeakerDialogueTurns(
        [
          { role: "questioner", theme: "", text: "ok?", head: "h", sub: "s", optional: false },
          { role: "anchor", theme: "g", text: "ans", head: "h", sub: "s", optional: false, fiveN1k: ["ne", "kim", "nerede", "ne_zaman", "neden", "nasil"] },
        ],
        { sources: ["https://a.example.com", "https://b.example.com"] },
      ),
    ).toThrow(/non-empty theme/i);
  });
});
