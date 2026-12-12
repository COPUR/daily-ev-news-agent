import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { After, Given, Then, When } from "@cucumber/cucumber";
import {
  MediaPipelineService,
  resolveMediaPipelineSettingsFromEnv,
  validateMediaPipelineSettings,
} from "../../../src/services/mediaPipeline/index.js";
import { FileMediaRunStore } from "../../../src/infrastructure/mediaPipeline/fileRunStore.js";
import type { MediaPipelineRun, MediaPipelineSettings, MediaStageWorker } from "../../../src/services/mediaPipeline/index.js";
import type { DenAcceptanceWorld } from "../support/world.js";

type MediaConfigScenarioState = {
  envMap: Record<string, string | undefined>;
  settings: MediaPipelineSettings | null;
  run: MediaPipelineRun | null;
  capturedStageSettings: MediaPipelineSettings[];
  workerCalls: number;
  tempDir: string | null;
  errors: Error[];
};

const states = new WeakMap<DenAcceptanceWorld, MediaConfigScenarioState>();

function getState(world: DenAcceptanceWorld): MediaConfigScenarioState {
  const existing = states.get(world);
  if (existing) return existing;
  const created: MediaConfigScenarioState = {
    envMap: {},
    settings: null,
    run: null,
    capturedStageSettings: [],
    workerCalls: 0,
    tempDir: null,
    errors: [],
  };
  states.set(world, created);
  return created;
}

After({ tags: "@DEN-99" }, function () {
  const s = states.get(this as DenAcceptanceWorld);
  if (s?.tempDir) {
    fs.rmSync(s.tempDir, { recursive: true, force: true });
  }
  states.delete(this as DenAcceptanceWorld);
});

When("the media pipeline resolves settings from clean defaults", function () {
  const state = getState(this as DenAcceptanceWorld);
  state.settings = resolveMediaPipelineSettingsFromEnv({});
  validateMediaPipelineSettings(state.settings);
});

Then(
  "voice.mode is {string}, video_profile active is {string} at 1080x1920 30fps, subtitles and strip_metadata are enabled, and loudness targets -14 LUFS \\/ -1.5 dBTP",
  function (expectedMode: string, expectedProfile: string) {
    const state = getState(this as DenAcceptanceWorld);
    assert.ok(state.settings);
    const cfgFeatures = state.settings.domains.media.screens.config.features;
    const voiceFeatures = state.settings.domains.media.screens.voice.features;
    assert.equal(voiceFeatures.tts_voice.mode, expectedMode);
    assert.equal(cfgFeatures.video_profile.active, expectedProfile);
    assert.equal(cfgFeatures.video_profile.width, 1080);
    assert.equal(cfgFeatures.video_profile.height, 1920);
    assert.equal(cfgFeatures.video_profile.fps, 30);
    assert.equal(cfgFeatures.video_profile.subtitles, true);
    assert.equal(cfgFeatures.video_profile.strip_metadata, true);
    assert.equal(cfgFeatures.loudness.target_lufs, -14);
    assert.equal(cfgFeatures.loudness.true_peak_limit_dbtp, -1.5);
  },
);

Then(
  "duration caps match the rewrite stage \\(15s to 45s with hard cap 45s\\) and publish remains disabled",
  function () {
    const state = getState(this as DenAcceptanceWorld);
    assert.ok(state.settings);
    const vp = state.settings.domains.media.screens.config.features.video_profile;
    const pub = state.settings.domains.publishing.screens.hitl_publish.features.x_publish;
    assert.equal(vp.min_s, 15);
    assert.equal(vp.max_s, 45);
    assert.equal(vp.hard_cap_s, 45);
    assert.equal(pub.dry_run, true);
    assert.equal(pub.url_in_main_post, false);
  },
);

Given(
  "Twelve-Factor overrides set voice.mode to {string} with safe reference WAV paths, video profile {string}, and shared anonymity terms",
  function (mode: string, profile: string) {
    const state = getState(this as DenAcceptanceWorld);
    state.envMap = {
      DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__MODE: mode,
      DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__FEMALE_REF_PATH: "voice/prep/female_ex1.wav",
      DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__MALE_REF_PATH: "voice/prep/male_ex1.wav",
      DEN_VIDEO_MEDIA__CONFIG__VIDEO_PROFILE__ACTIVE: profile,
      DEN_VIDEO_EDITORIAL__STORY_PIPELINE__SCRIPT_5N1K__MIN_SECONDS: "18",
      DEN_VIDEO_EDITORIAL__STORY_PIPELINE__SCRIPT_5N1K__MAX_SECONDS: "40",
      DEN_EDITORIAL_ANONYMITY_FORBIDDEN_TERMS: "term_one,term_two",
    };
  },
);

When(
  "the media pipeline starts a Shorts run without explicit settings",
  async function () {
    const state = getState(this as DenAcceptanceWorld);
    state.tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "den99-bdd-"));
    const prevEnv = { ...process.env };
    Object.assign(process.env, state.envMap);
    try {
      const worker: MediaStageWorker = {
        async run(stage, ctx) {
          state.workerCalls += 1;
          state.capturedStageSettings.push(ctx.settings);
          if (stage === "render_9x16") {
            return { output_path: "out/shorts_720.mp4" };
          }
          return { stage };
        },
      };
      const service = new MediaPipelineService(
        new FileMediaRunStore(path.join(state.tempDir, "runs")),
        worker,
      );
      state.run = await service.start({
        trigger: "manual",
        workDir: state.tempDir,
      });
    } finally {
      for (const k of Object.keys(state.envMap)) {
        if (prevEnv[k] === undefined) delete process.env[k];
        else process.env[k] = prevEnv[k];
      }
    }
  },
);

Then(
  "the pipeline passes the resolved clone paths, 720x1280 resolution, shared duration bounds, and anonymity terms to every stage worker",
  function () {
    const state = getState(this as DenAcceptanceWorld);
    assert.ok(state.run);
    assert.equal(state.workerCalls, 8);
    const passed = state.capturedStageSettings[0];
    assert.ok(passed);
    const vp = passed.domains.media.screens.config.features.video_profile;
    const tv = passed.domains.media.screens.voice.features.tts_voice;
    const anon = passed.domains.editorial.screens.config.features.anonymity;
    assert.equal(tv.mode, "clone");
    assert.deepEqual(tv.reference_paths, {
      female: "voice/prep/female_ex1.wav",
      male: "voice/prep/male_ex1.wav",
    });
    assert.equal(vp.active, "x_portrait_720x1280");
    assert.equal(vp.width, 720);
    assert.equal(vp.height, 1280);
    assert.equal(vp.min_s, 18);
    assert.equal(vp.max_s, 40);
    assert.deepEqual(anon.forbidden_terms, ["term_one", "term_two"]);
  },
);

When(
  "invalid reference paths or inverted duration bounds are supplied to the media pipeline",
  async function () {
    const state = getState(this as DenAcceptanceWorld);
    state.tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "den99-invalid-"));
    const badWorker: MediaStageWorker = {
      async run() {
        state.workerCalls += 1;
        return {};
      },
    };
    const service = new MediaPipelineService(
      new FileMediaRunStore(path.join(state.tempDir, "runs")),
      badWorker,
    );

    try {
      const badRef = resolveMediaPipelineSettingsFromEnv({
        DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__MODE: "clone",
        DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__FEMALE_REF_PATH: "../secret/tokens.env",
      });
      await service.start({ trigger: "manual", workDir: state.tempDir, settings: badRef });
    } catch (err) {
      state.errors.push(err as Error);
    }

    try {
      const invertedDur = resolveMediaPipelineSettingsFromEnv({
        DEN_VIDEO_MEDIA__CONFIG__VIDEO_PROFILE__MIN_S: "40",
        DEN_VIDEO_MEDIA__CONFIG__VIDEO_PROFILE__MAX_S: "20",
      });
      validateMediaPipelineSettings(invertedDur);
    } catch (err) {
      state.errors.push(err as Error);
    }
  },
);

Then(
  "the pipeline rejects the configuration before calling any stage worker",
  function () {
    const state = getState(this as DenAcceptanceWorld);
    assert.equal(state.errors.length, 2);
    assert.equal(state.workerCalls, 0);
  },
);
