import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import dotenv from "dotenv";
import { afterEach, describe, expect, it } from "vitest";
import { FileMediaRunStore } from "../src/infrastructure/mediaPipeline/fileRunStore.js";
import { HttpMediaStageWorker } from "../src/infrastructure/mediaPipeline/httpWorker.js";
import {
  MediaPipelineService,
  resolveMediaPipelineSettingsFromEnv,
  validateMediaPipelineSettings,
  buildTtsCloneRequestPlan,
  evaluateTtsSimilarityAndLogs,
  formatRedactedTtsCallLogEntry,
  validateUltimateVoiceProfile,
} from "../src/services/mediaPipeline/index.js";

const ENV_KEYS = [
  "DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__MODE",
  "DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__FEMALE_REF_PATH",
  "DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__FEMALE_PROMPT_WAV_PATH",
  "DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__FEMALE_PROMPT_TEXT",
  "DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__FEMALE_CONSENTED",
  "DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__FEMALE_CONSENT_AT",
  "DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__MALE_REF_PATH",
  "DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__MALE_PROMPT_WAV_PATH",
  "DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__MALE_PROMPT_TEXT",
  "DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__MALE_CONSENTED",
  "DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__MALE_CONSENT_AT",
  "DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__CFG",
  "DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__STEPS",
  "DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__ECAPA_MIN_COSINE",
  "DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__SUPER_RESOLUTION",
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

function buildConsentedCloneEnv(): Record<string, string> {
  return {
    DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__MODE: "clone",
    DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__FEMALE_REF_PATH: "voices/female_ref.wav",
    DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__FEMALE_PROMPT_WAV_PATH: "voices/female_prompt.wav",
    DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__FEMALE_PROMPT_TEXT: "Elektrikli araçlarda hızlı şarj ağı genişliyor.",
    DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__FEMALE_CONSENTED: "true",
    DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__FEMALE_CONSENT_AT: "2026-12-07T08:46:00Z",
    DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__MALE_REF_PATH: "voices/male_ref.wav",
    DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__MALE_PROMPT_WAV_PATH: "voices/male_prompt.wav",
    DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__MALE_PROMPT_TEXT: "Bu düzenleme sürücüleri nasıl etkiliyor?",
    DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__MALE_CONSENTED: "true",
    DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__MALE_CONSENT_AT: "2026-12-07T08:46:00Z",
    DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__CFG: "2.5",
    DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__STEPS: "16",
    DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__ECAPA_MIN_COSINE: "0.65",
    DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__SUPER_RESOLUTION: "false",
  };
}

describe("DEN-103 two-voice TTS fidelity (Kizagan ultimate clone, consent & similarity gate)", () => {
  it('fails closed with "consent required" when cloning is requested for a voice without an owner consent record', () => {
    const envWithoutConsent = buildConsentedCloneEnv();
    delete envWithoutConsent.DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__MALE_CONSENTED;
    delete envWithoutConsent.DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__MALE_CONSENT_AT;

    const settings = resolveMediaPipelineSettingsFromEnv(envWithoutConsent);
    const ttsVoice = settings.domains.media.screens.voice.features.tts_voice as Record<string, unknown>;

    expect(() => buildTtsCloneRequestPlan(ttsVoice, ["female_clone", "male_clone"])).toThrow(/consent required/i);

    // Revoked consent (consented=false) also fails with "consent required"
    const revokedEnv = buildConsentedCloneEnv();
    revokedEnv.DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__FEMALE_CONSENTED = "false";
    const revokedSettings = resolveMediaPipelineSettingsFromEnv(revokedEnv);
    expect(() =>
      buildTtsCloneRequestPlan(
        revokedSettings.domains.media.screens.voice.features.tts_voice as Record<string, unknown>,
        ["female_clone"],
      ),
    ).toThrow(/consent required/i);
  });

  it("validates tts_voice ultimate cloning schema (cfg 2.5, steps 16, super_resolution false, safe relative paths)", () => {
    const settings = resolveMediaPipelineSettingsFromEnv(buildConsentedCloneEnv());
    validateMediaPipelineSettings(settings);

    const ttsVoice = settings.domains.media.screens.voice.features.tts_voice as Record<string, unknown>;
    const voices = ttsVoice.voices as Record<string, Record<string, unknown>>;
    const female = validateUltimateVoiceProfile("female_clone", voices.female_clone);
    const male = validateUltimateVoiceProfile("male_clone", voices.male_clone);

    expect(female).toMatchObject({
      speaker_id: "female_clone",
      conditioning_mode: "ultimate",
      reference_wav_path: "voices/female_ref.wav",
      prompt_wav_path: "voices/female_prompt.wav",
      cfg: 2.5,
      steps: 16,
      super_resolution: false,
      ecapa_min_cosine: 0.65,
      consent: {
        consented: true,
        consented_by: "owner",
        consented_at: "2026-12-07T08:46:00Z",
      },
    });
    expect(male.conditioning_mode).toBe("ultimate");

    // Path traversal or out-of-range cfg/steps rejected
    expect(() =>
      validateUltimateVoiceProfile("female_clone", {
        ...voices.female_clone,
        prompt_wav_path: "../outside/secret.wav",
      }),
    ).toThrow(/traverse|safe relative/i);
    expect(() =>
      validateUltimateVoiceProfile("female_clone", {
        ...voices.female_clone,
        super_resolution: true,
      }),
    ).toThrow(/super_resolution/i);
  });

  it("enforces ECAPA cosine >= 0.65 similarity gate per voice and rejects low reference-only scores", () => {
    const okResult = evaluateTtsSimilarityAndLogs(
      {
        voice_metrics: {
          female_clone: { ecapa_cosine: 0.71, resemblyzer_cosine: 0.89 },
          male_clone: { ecapa_cosine: 0.81, resemblyzer_cosine: 0.87 },
        },
        tts_calls: [
          {
            voice_id: "female_clone",
            prompt_cache_mode: "ultimate",
            ref_audio_feat_shape: [1, 1024, 256],
            cfg: 2.5,
            steps: 16,
            seed: 42,
            ecapa_cosine: 0.71,
          },
          {
            voice_id: "male_clone",
            prompt_cache_mode: "ultimate",
            ref_audio_feat_shape: [1, 1024, 256],
            cfg: 2.5,
            steps: 16,
            seed: 43,
            ecapa_cosine: 0.81,
          },
        ],
      },
      { requestedVoices: ["female_clone", "male_clone"], minEcapaCosine: 0.65 },
    );

    expect(okResult.sanitizedCalls).toHaveLength(2);
    expect(okResult.sanitizedCalls[0].prompt_cache_mode).toBe("ultimate");
    expect(okResult.sanitizedCalls[0].ref_audio_feat_shape).toEqual([1, 1024, 256]);

    // Low score (e.g. reference-only 0.149) fails similarity gate
    expect(() =>
      evaluateTtsSimilarityAndLogs(
        {
          voice_metrics: {
            female_clone: { ecapa_cosine: 0.71 },
            male_clone: { ecapa_cosine: 0.149 },
          },
          tts_calls: [
            { voice_id: "female_clone", prompt_cache_mode: "ultimate", ref_audio_feat_shape: [1, 1024, 256] },
            { voice_id: "male_clone", prompt_cache_mode: "reference", ref_audio_feat_shape: [1, 512, 128] },
          ],
        },
        { requestedVoices: ["female_clone", "male_clone"], minEcapaCosine: 0.65 },
      ),
    ).toThrow(/ECAPA|0\.65|similarity/i);
  });

  it("logs every TTS call with prompt_cache_mode and ref_audio_feat_shape while redacting secrets", () => {
    const fakeSecret = ["sk", "proj", "unitTestSecretToken0123456789"].join("-");
    const sanitized = formatRedactedTtsCallLogEntry({
      voice_id: "female_clone",
      prompt_cache_mode: "ultimate",
      ref_audio_feat_shape: [1, 1024, 256],
      cfg: 2.5,
      steps: 16,
      seed: 101,
      reference_wav_path: "voices/female_ref.wav",
      prompt_wav_path: "voices/female_prompt.wav",
      api_key: fakeSecret,
      note: `bearer ${fakeSecret}`,
    });

    const serialized = JSON.stringify(sanitized);
    expect(serialized).not.toContain(fakeSecret);
    expect(sanitized.prompt_cache_mode).toBe("ultimate");
    expect(sanitized.ref_audio_feat_shape).toEqual([1, 1024, 256]);
    expect(sanitized).not.toHaveProperty("api_key");

    expect(() =>
      formatRedactedTtsCallLogEntry({
        voice_id: "female_clone",
        prompt_cache_mode: "",
        ref_audio_feat_shape: [1, 1024, 256],
      }),
    ).toThrow(/prompt_cache_mode/i);
    expect(() =>
      formatRedactedTtsCallLogEntry({
        voice_id: "female_clone",
        prompt_cache_mode: "ultimate",
        ref_audio_feat_shape: [],
      }),
    ).toThrow(/ref_audio_feat_shape/i);
  });

  it("parses default .env.example cleanly in mode=default without triggering empty voice clone profiles", () => {
    const examplePath = path.resolve(import.meta.dirname, "../.env.example");
    const parsed = dotenv.parse(fs.readFileSync(examplePath, "utf8"));
    const settings = resolveMediaPipelineSettingsFromEnv(parsed);
    validateMediaPipelineSettings(settings);
    const ttsVoice = settings.domains.media.screens.voice.features.tts_voice as Record<string, unknown>;
    expect(ttsVoice.mode).toBe("default");
    expect(ttsVoice.voices).toBeUndefined();
    expect(ttsVoice.super_resolution).toBe(false);
  });

  it("integrates MediaPipelineService & HttpMediaStageWorker: enforces consent before TTS, forwards ttsClonePlan, and enforces ECAPA >= 0.65", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "den-103-svc-"));
    tempDirs.push(dir);

    const httpSecret = ["sk", "http", "unitPersistSecret0123456789"].join("-");
    const seenPayloads: Array<{ stage: string; body: Record<string, unknown> }> = [];
    let forceLowSimilarity = false;
    const server = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => {
        raw += c;
      });
      req.on("end", () => {
        const parsed = JSON.parse(raw || "{}") as Record<string, unknown>;
        const stage = (req.url || "").replace(/^\/stages\//, "");
        seenPayloads.push({ stage, body: parsed });
        const output =
          stage === "tts_two_speaker"
            ? {
                voice_metrics: {
                  female_clone: { ecapa_cosine: 0.73, resemblyzer_cosine: 0.89 },
                  male_clone: { ecapa_cosine: forceLowSimilarity ? 0.14 : 0.81, resemblyzer_cosine: 0.85 },
                },
                tts_calls: [
                  {
                    voice_id: "female_clone",
                    prompt_cache_mode: "ultimate",
                    ref_audio_feat_shape: [1, 1024, 256],
                    cfg: 2.5,
                    steps: 16,
                    seed: 7,
                    api_key: httpSecret,
                    note: `bearer ${httpSecret}`,
                  },
                  { voice_id: "male_clone", prompt_cache_mode: "ultimate", ref_audio_feat_shape: [1, 1024, 256], cfg: 2.5, steps: 16, seed: 8 },
                ],
              }
            : stage === "render_9x16"
              ? { output_path: "/tmp/den-103.mp4" }
              : { ok: true };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ output }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      const store = new FileMediaRunStore(path.join(dir, "runs"));
      const worker = new HttpMediaStageWorker({ baseUrl, timeoutMs: 5000 });
      const service = new MediaPipelineService(store, worker);

      // 1. Missing consent blocks BEFORE worker tts_two_speaker HTTP call
      const noConsentEnv = buildConsentedCloneEnv();
      delete noConsentEnv.DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__MALE_CONSENTED;
      const noConsentRun = await service.start({
        trigger: "api",
        seed: "den-103-no-consent",
        workDir: dir,
        settings: resolveMediaPipelineSettingsFromEnv(noConsentEnv),
      });
      expect(noConsentRun.status).toBe("failed");
      expect(noConsentRun.stages.find((s) => s.name === "tts_two_speaker")?.error).toMatch(/consent required/i);
      expect(seenPayloads.filter((p) => p.stage === "tts_two_speaker")).toHaveLength(0);

      // 2. Consented voices succeed & forward ttsClonePlan with sanitized logs
      const goodSettings = resolveMediaPipelineSettingsFromEnv(buildConsentedCloneEnv());
      const okRun = await service.start({
        trigger: "api",
        seed: "den-103-ok",
        workDir: dir,
        settings: goodSettings,
      });
      expect(okRun.status).toBe("awaiting_approval");
      const ttsCallPayload = seenPayloads.find((p) => p.stage === "tts_two_speaker")?.body;
      expect((ttsCallPayload?.ttsClonePlan as { voices?: unknown[] })?.voices).toHaveLength(2);
      const ttsStage = okRun.stages.find((s) => s.name === "tts_two_speaker");
      expect(ttsStage?.status).toBe("success");
      expect((ttsStage?.output?.sanitized_tts_calls as unknown[])?.length).toBe(2);
      expect((ttsStage?.output?.tts_calls as unknown[])?.length).toBe(2);
      expect((ttsStage?.output?.tts_calls as Array<Record<string, unknown>>)[0]).not.toHaveProperty("api_key");
      expect(JSON.stringify(ttsStage?.output)).not.toContain(httpSecret);
      const persistedRun = await store.get(okRun.id);
      expect(JSON.stringify(persistedRun)).not.toContain(httpSecret);

      // 3. Low ECAPA cosine fails tts_two_speaker stage cleanly
      forceLowSimilarity = true;
      const lowSimRun = await service.start({
        trigger: "api",
        seed: "den-103-low-sim",
        workDir: dir,
        settings: goodSettings,
      });
      expect(lowSimRun.status).toBe("failed");
      expect(lowSimRun.stages.find((s) => s.name === "tts_two_speaker")?.error).toMatch(/ECAPA|0\.65|similarity/i);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
