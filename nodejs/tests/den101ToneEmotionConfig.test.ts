import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";
import { env } from "../src/config/env.js";
import { FileMediaRunStore } from "../src/infrastructure/mediaPipeline/fileRunStore.js";
import { HttpMediaStageWorker } from "../src/infrastructure/mediaPipeline/httpWorker.js";
import { createMediaPipelineRouter } from "../src/routes/mediaPipeline.js";
import { createPlatformAdminRouter } from "../src/routes/platformAdmin.js";
import {
  EMOTIONS_AVAILABLE,
  EditorialToneError,
  MediaPipelineConfigError,
  MediaPipelineService,
  buildDialogueScriptTonePrompt,
  parseSelectedEmotions,
  resolveMediaPipelineSettingsFromEnv,
  validateEditorialToneSettings,
  validateMediaPipelineSettings,
  verifyTonePreservesFacts,
} from "../src/services/mediaPipeline/index.js";

const TONE_ENV_KEYS = [
  "DEN_VIDEO_EDITORIAL__CONFIG__TONE__EMOTIONS_SELECTED",
  "DEN_VIDEO_EDITORIAL__CONFIG__TONE__INTENSITY",
  "DEN_VIDEO_EDITORIAL__CONFIG__TONE__FACTS_OVERRIDE_TONE",
  "DEN_VIDEO_EDITORIAL__CONFIG__TONE__TTS_STYLE_HINT",
  "RUNTIME_CONFIG_FILE",
  "RUNTIME_CONFIG_WRITABLE",
] as const;

describe("DEN-101 tone/emotion multi-checkbox config & fact-override gate", () => {
  const savedEnv: Record<string, string | undefined> = Object.fromEntries(
    TONE_ENV_KEYS.map((k) => [k, process.env[k]]),
  );

  afterEach(() => {
    for (const key of TONE_ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  it("validates allowed emotions, deduplicates order, bounds intensity [0..1], and enforces facts_override_tone=true", () => {
    expect(EMOTIONS_AVAILABLE).toEqual(["heyecan", "müjde", "merak", "güven", "aciliyet", "nötr"]);
    expect(parseSelectedEmotions("heyecan, müjde, heyecan")).toEqual(["heyecan", "müjde"]);
    expect(parseSelectedEmotions(["merak", "güven"])).toEqual(["merak", "güven"]);

    expect(() => parseSelectedEmotions("")).toThrow(EditorialToneError);
    expect(() => parseSelectedEmotions(["unknown_mood"])).toThrow(EditorialToneError);

    expect(() =>
      validateEditorialToneSettings({
        emotions_available: [...EMOTIONS_AVAILABLE],
        emotions_selected: ["heyecan", "müjde"],
        intensity: 1.4,
        facts_override_tone: true,
      }),
    ).toThrow(EditorialToneError);

    expect(() =>
      validateEditorialToneSettings({
        emotions_available: [...EMOTIONS_AVAILABLE],
        emotions_selected: ["heyecan"],
        intensity: 0.7,
        facts_override_tone: false,
      }),
    ).toThrow(EditorialToneError);

    expect(() =>
      resolveMediaPipelineSettingsFromEnv({
        DEN_VIDEO_EDITORIAL__CONFIG__TONE__EMOTIONS_SELECTED: "invalid_emotion",
      }),
    ).toThrow(MediaPipelineConfigError);

    expect(() =>
      resolveMediaPipelineSettingsFromEnv({
        DEN_VIDEO_EDITORIAL__CONFIG__TONE__INTENSITY: "1.5",
      }),
    ).toThrow(MediaPipelineConfigError);

    expect(() =>
      resolveMediaPipelineSettingsFromEnv({
        DEN_VIDEO_EDITORIAL__CONFIG__TONE__FACTS_OVERRIDE_TONE: "false",
      }),
    ).toThrow(MediaPipelineConfigError);

    const cfg = resolveMediaPipelineSettingsFromEnv({
      DEN_VIDEO_EDITORIAL__CONFIG__TONE__EMOTIONS_SELECTED: "heyecan,müjde",
      DEN_VIDEO_EDITORIAL__CONFIG__TONE__INTENSITY: "0.7",
      DEN_VIDEO_EDITORIAL__CONFIG__TONE__TTS_STYLE_HINT: "enerjik ama net",
    });
    validateMediaPipelineSettings(cfg);
    expect(cfg.domains.editorial.screens.config.features.tone).toEqual({
      emotions_available: ["heyecan", "müjde", "merak", "güven", "aciliyet", "nötr"],
      emotions_selected: ["heyecan", "müjde"],
      intensity: 0.7,
      facts_override_tone: true,
      tts_style_hint: "enerjik ama net",
    });
  });

  it("persists tone selections through passkey-protected /system/config and reflects them in /media-pipeline/stages", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "den-101-config-"));
    const prevEnvFile = env.RUNTIME_CONFIG_FILE;
    try {
      const runtimeFile = path.join(tmpDir, "runtime.env");
      process.env.RUNTIME_CONFIG_FILE = runtimeFile;
      (env as { RUNTIME_CONFIG_FILE: string }).RUNTIME_CONFIG_FILE = runtimeFile;
      process.env.RUNTIME_CONFIG_WRITABLE = "true";

      const app = express();
      app.use(express.json());
      app.use(
        createPlatformAdminRouter({
          authorizeAdmin: async () => ({ username: "op_owner", role: "owner" }),
        }),
      );
      app.use(
        createMediaPipelineRouter({
          workRoot: tmpDir,
          authorizeOperator: async () => ({ actorId: "op_owner", role: "owner" }),
        }),
      );

      const badEmotion = await request(app)
        .put("/system/config/DEN_VIDEO_EDITORIAL__CONFIG__TONE__EMOTIONS_SELECTED")
        .send({ value: "heyecan,fake_emotion" });
      expect(badEmotion.status).toBe(400);

      const badIntensity = await request(app)
        .put("/system/config/DEN_VIDEO_EDITORIAL__CONFIG__TONE__INTENSITY")
        .send({ value: "1.9" });
      expect(badIntensity.status).toBe(400);

      const okEmotions = await request(app)
        .put("/system/config/DEN_VIDEO_EDITORIAL__CONFIG__TONE__EMOTIONS_SELECTED")
        .send({ value: "heyecan,müjde" });
      expect(okEmotions.status).toBe(200);

      const okIntensity = await request(app)
        .put("/system/config/DEN_VIDEO_EDITORIAL__CONFIG__TONE__INTENSITY")
        .send({ value: "0.7" });
      expect(okIntensity.status).toBe(200);

      const stagesRes = await request(app).get("/media-pipeline/stages");
      expect(stagesRes.status).toBe(200);
      expect(stagesRes.body.settings.domains.editorial.screens.config.features.tone).toMatchObject({
        emotions_selected: ["heyecan", "müjde"],
        intensity: 0.7,
        facts_override_tone: true,
      });
    } finally {
      (env as { RUNTIME_CONFIG_FILE: string }).RUNTIME_CONFIG_FILE = prevEnvFile;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("injects selected emotions + intensity into script_dialogue tonePrompt and verifies numbers/dates against sources", async () => {
    const prompt = buildDialogueScriptTonePrompt({
      emotions_available: [...EMOTIONS_AVAILABLE],
      emotions_selected: ["heyecan", "aciliyet"],
      intensity: 0.85,
      facts_override_tone: true,
    });
    expect(prompt).toContain("heyecan, aciliyet");
    expect(prompt).toContain("0.85");
    expect(prompt).toMatch(/değiştirilmeden/i);

    const sources = [
      "Düzenleme 15 Aralık tarihinde yürürlüğe girecek ve hızlanma oranı %65 olarak açıklandı.",
    ];
    expect(() =>
      verifyTonePreservesFacts(
        sources,
        "Müjde! 15 Aralık itibarıyla yeni sistem %65 oranla başlıyor.",
      ),
    ).not.toThrow();

    expect(() =>
      verifyTonePreservesFacts(
        sources,
        "Müjde! 16 Aralık itibarıyla yeni sistem %65 oranla başlıyor.",
      ),
    ).toThrow(/fact.?gate/i);

    expect(() =>
      verifyTonePreservesFacts(
        sources,
        "Müjde! 15 Aralık itibarıyla yeni sistem %70 oranla başlıyor.",
      ),
    ).toThrow(/fact.?gate/i);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "den-101-svc-"));
    try {
      const settings = resolveMediaPipelineSettingsFromEnv({
        DEN_VIDEO_EDITORIAL__CONFIG__TONE__EMOTIONS_SELECTED: "heyecan,müjde",
        DEN_VIDEO_EDITORIAL__CONFIG__TONE__INTENSITY: "0.7",
      });
      let sentBody: Record<string, unknown> = {};
      const httpWorker = new HttpMediaStageWorker({
        baseUrl: "http://worker.internal:8010",
        fetchImpl: (async (_url, init) => {
          sentBody = JSON.parse(String(init?.body || "{}"));
          return new Response(
            JSON.stringify({
              output: {
                script_text: "15 Aralık günü %65 artış sağlandı.",
              },
            }),
            { status: 200 },
          );
        }) as typeof fetch,
      });

      const okService = new MediaPipelineService(new FileMediaRunStore(path.join(dir, "runs")), httpWorker);
      const okRun = await okService.start({
        trigger: "api",
        seed: "den-101-ok",
        workDir: dir,
        settings,
        factCheckSources: sources,
      });
      expect(okRun.status).toBe("awaiting_approval");
      expect(String(sentBody.tonePrompt || "")).toContain("heyecan, müjde");

      const badService = new MediaPipelineService(new FileMediaRunStore(path.join(dir, "runs")), {
        async run(stage) {
          if (stage === "script_dialogue") {
            return { script_text: "20 Aralık tarihinde %99 artış oldu." };
          }
          return { ok: true, stage };
        },
      });
      const failedRun = await badService.start({
        trigger: "api",
        seed: "den-101-bad-fact",
        workDir: dir,
        settings,
        factCheckSources: sources,
      });
      expect(failedRun.status).toBe("failed");
      expect(failedRun.stages.find((s) => s.name === "script_dialogue")?.error).toMatch(/fact.?gate/i);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("renders dashboard multi-checkbox controls for all six emotions and saves via /system/config", async () => {
    const html = fs.readFileSync(path.resolve("public/dashboard/index.html"), "utf8");
    const appJs = fs.readFileSync(path.resolve("public/dashboard/app.js"), "utf8");

    for (const emotion of EMOTIONS_AVAILABLE) {
      expect(html).toContain(`data-tone-emotion="${emotion}"`);
    }
    expect(html).toContain('id="toneIntensityInput"');
    expect(html).toContain('id="toneSaveBtn"');
    expect(html).toContain('id="toneSaveStatus"');

    expect(appJs).toContain("DEN_VIDEO_EDITORIAL__CONFIG__TONE__EMOTIONS_SELECTED");
    expect(appJs).toContain("DEN_VIDEO_EDITORIAL__CONFIG__TONE__INTENSITY");
    expect(appJs).toContain("toneSaveBtn");
    const toneSection = appJs.slice(appJs.indexOf("function syncToneEmotionControls"));
    expect(toneSection).not.toContain("innerHTML");

    // Unauthenticated /system/config access must still fail closed with 401 when no authorizeAdmin override is supplied
    const unauthApp = express();
    unauthApp.use(express.json());
    unauthApp.use(createPlatformAdminRouter());
    const unauthRes = await request(unauthApp)
      .put("/system/config/DEN_VIDEO_EDITORIAL__CONFIG__TONE__EMOTIONS_SELECTED")
      .send({ value: "heyecan" });
    expect(unauthRes.status).toBe(401);
  });

  it("handles ttsStylePrefix prompts, dialogue turn arrays, ISO/dot dates, and decimal comma normalization cleanly", async () => {
    const promptWithTts = buildDialogueScriptTonePrompt(
      {
        emotions_available: [...EMOTIONS_AVAILABLE],
        emotions_selected: ["güven", "nötr"],
        intensity: 0.65,
        facts_override_tone: true,
        tts_style_hint: "sakin ve otoriter",
      },
      { ttsStylePrefix: true },
    );
    expect(promptWithTts).toContain("(sakin ve otoriter)");

    const sources = ["Rapor 2026-12-15 ve 15.12.2026 tarihinde %12,5 büyüme ve yüzde 8 kapasite bildirdi."];
    expect(() =>
      verifyTonePreservesFacts(sources, "2026-12-15 ve 15.12.2026 tarihlerinde büyüme %12.5 ve %8 oldu."),
    ).not.toThrow();

    expect(() =>
      verifyTonePreservesFacts(sources, "2026-12-15 ve 15.12.2026 tarihlerinde büyüme %12,5 ve %8, ayrıca 99 adet oldu."),
    ).toThrow(/fact.?gate/i);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "den-101-turns-"));
    try {
      const settings = resolveMediaPipelineSettingsFromEnv({});
      const svc = new MediaPipelineService(new FileMediaRunStore(path.join(dir, "runs")), {
        async run(stage) {
          if (stage === "script_dialogue") {
            return {
              turns: [
                { role: "questioner", text: "15 Aralık günü oran nedir?" },
                { role: "anchor", text: "%65 seviyesinde." },
              ],
            };
          }
          return { ok: true, stage };
        },
      });
      const okRun = await svc.start({
        trigger: "api",
        seed: "turns-ok",
        workDir: dir,
        settings,
        factCheckSources: ["Kaynaklar 15 Aralık için %65 diyor."],
      });
      expect(okRun.status).toBe("awaiting_approval");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
