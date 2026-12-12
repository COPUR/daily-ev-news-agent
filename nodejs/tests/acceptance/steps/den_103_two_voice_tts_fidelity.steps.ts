import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { After, Given, Then, When } from "@cucumber/cucumber";
import { FileMediaRunStore } from "../../../src/infrastructure/mediaPipeline/fileRunStore.js";
import {
  MediaPipelineService,
  resolveMediaPipelineSettingsFromEnv,
  evaluateTtsSimilarityAndLogs,
  type MediaPipelineRun,
  type MediaPipelineSettings,
  type MediaStageWorker,
} from "../../../src/services/mediaPipeline/index.js";
import type { DenAcceptanceWorld } from "../support/world.js";

type Den103State = {
  tempDir: string | null;
  settings: MediaPipelineSettings | null;
  run: MediaPipelineRun | null;
  lowSimError: Error | null;
};

const states = new WeakMap<DenAcceptanceWorld, Den103State>();

function getState(world: DenAcceptanceWorld): Den103State {
  const existing = states.get(world);
  if (existing) return existing;
  const created: Den103State = {
    tempDir: null,
    settings: null,
    run: null,
    lowSimError: null,
  };
  states.set(world, created);
  return created;
}

After({ tags: "@DEN-103" }, function () {
  const s = states.get(this as DenAcceptanceWorld);
  if (!s) return;
  if (s.tempDir) fs.rmSync(s.tempDir, { recursive: true, force: true });
  states.delete(this as DenAcceptanceWorld);
});

Given("a voice without a consent record in tts_voice.voices", function () {
  const state = getState(this as DenAcceptanceWorld);
  state.settings = resolveMediaPipelineSettingsFromEnv({
    DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__MODE: "clone",
    DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__FEMALE_REF_PATH: "voices/female_ref.wav",
    DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__FEMALE_PROMPT_WAV_PATH: "voices/female_prompt.wav",
    DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__FEMALE_PROMPT_TEXT: "Örnek temiz ses cümlesi.",
  });
});

When("synthesis is requested with that voice", async function () {
  const state = getState(this as DenAcceptanceWorld);
  state.tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "den-103-consent-"));
  const worker: MediaStageWorker = {
    async run(stage) {
      return stage === "render_9x16" ? { output_path: "/tmp/den-103.mp4" } : { ok: true };
    },
  };
  const service = new MediaPipelineService(new FileMediaRunStore(path.join(state.tempDir, "runs")), worker);
  state.run = await service.start({
    trigger: "api",
    seed: "den-103-consent-check",
    workDir: state.tempDir,
    settings: state.settings!,
    ttsVoices: ["female_clone"],
  });
});

Then('the job fails with "consent required"', function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.equal(state.run?.status, "failed");
  const err = state.run?.stages.find((s) => s.name === "tts_two_speaker")?.error ?? "";
  assert.match(err, /consent required/i);
});

Given("the female and male reference samples", function () {
  const state = getState(this as DenAcceptanceWorld);
  state.settings = resolveMediaPipelineSettingsFromEnv({
    DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__MODE: "clone",
    DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__FEMALE_REF_PATH: "voices/female_ref.wav",
    DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__FEMALE_PROMPT_WAV_PATH: "voices/female_prompt.wav",
    DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__FEMALE_PROMPT_TEXT: "Kadın konuşmacı örnek cümlesi.",
    DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__FEMALE_CONSENTED: "true",
    DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__FEMALE_CONSENT_AT: "2026-12-07T08:46:00Z",
    DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__MALE_REF_PATH: "voices/male_ref.wav",
    DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__MALE_PROMPT_WAV_PATH: "voices/male_prompt.wav",
    DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__MALE_PROMPT_TEXT: "Erkek konuşmacı örnek cümlesi.",
    DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__MALE_CONSENTED: "true",
    DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__MALE_CONSENT_AT: "2026-12-07T08:46:00Z",
  });
});

When("the TTS stage synthesizes the dialogue", async function () {
  const state = getState(this as DenAcceptanceWorld);
  state.tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "den-103-sim-"));
  const secretFixture = ["sk", "bdd", "secretFilterTest0123456789"].join("-");
  const worker: MediaStageWorker = {
    async run(stage) {
      if (stage === "tts_two_speaker") {
        return {
          voice_metrics: {
            female_clone: { ecapa_cosine: 0.71, resemblyzer_cosine: 0.89 },
            male_clone: { ecapa_cosine: 0.81, resemblyzer_cosine: 0.86 },
          },
          tts_calls: [
            {
              voice_id: "female_clone",
              prompt_cache_mode: "ultimate",
              ref_audio_feat_shape: [1, 1024, 256],
              cfg: 2.5,
              steps: 16,
              seed: 11,
              token: secretFixture,
            },
            {
              voice_id: "male_clone",
              prompt_cache_mode: "ultimate",
              ref_audio_feat_shape: [1, 1024, 256],
              cfg: 2.5,
              steps: 16,
              seed: 12,
            },
          ],
        };
      }
      if (stage === "render_9x16") return { output_path: "/tmp/den-103-sim.mp4" };
      return { ok: true };
    },
  };
  const service = new MediaPipelineService(new FileMediaRunStore(path.join(state.tempDir, "runs")), worker);
  state.run = await service.start({
    trigger: "api",
    seed: "den-103-sim-run",
    workDir: state.tempDir,
    settings: state.settings!,
    ttsVoices: ["female_clone", "male_clone"],
  });

  try {
    evaluateTtsSimilarityAndLogs(
      {
        voice_metrics: {
          female_clone: { ecapa_cosine: 0.71 },
          male_clone: { ecapa_cosine: 0.14 },
        },
        tts_calls: [
          { voice_id: "female_clone", prompt_cache_mode: "ultimate", ref_audio_feat_shape: [1, 1024, 256] },
          { voice_id: "male_clone", prompt_cache_mode: "reference", ref_audio_feat_shape: [1, 512, 128] },
        ],
      },
      { requestedVoices: ["female_clone", "male_clone"], minEcapaCosine: 0.65 },
    );
  } catch (err) {
    state.lowSimError = err as Error;
  }
});

Then("ECAPA cosine to the reference is at least 0.65 per voice, else the stage fails", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.equal(state.run?.status, "awaiting_approval");
  assert.ok(state.lowSimError);
  assert.match(state.lowSimError.message, /0\.65|ECAPA|similarity/i);
});

Then("every call is logged with prompt-cache mode and reference feature shape, without secrets", function () {
  const state = getState(this as DenAcceptanceWorld);
  const output = state.run?.stages.find((s) => s.name === "tts_two_speaker")?.output ?? {};
  assert.ok(!JSON.stringify(output).includes("secretFilterTest0123456789"));
  const persistedCalls = output.tts_calls as Array<Record<string, unknown>>;
  assert.equal(persistedCalls.length, 2);
  const calls = output.sanitized_tts_calls as Array<Record<string, unknown>>;
  assert.equal(calls.length, 2);
  for (const call of [...calls, ...persistedCalls]) {
    assert.equal(call.prompt_cache_mode, "ultimate");
    assert.ok(Array.isArray(call.ref_audio_feat_shape) && call.ref_audio_feat_shape.length > 0);
    assert.ok(!("token" in call));
    assert.ok(!JSON.stringify(call).includes("secretFilterTest0123456789"));
  }
});
