import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FileMediaRunStore } from "../src/infrastructure/mediaPipeline/fileRunStore.js";
import {
  MediaPipelineConfigError,
  MediaPipelineService,
  defaultMediaSettings,
  resolveMediaPipelineSettingsFromEnv,
  validateMediaPipelineSettings,
} from "../src/services/mediaPipeline/index.js";

describe("DEN-99 config-driven TTS/video Twelve-Factor settings", () => {
  it("resolves documented defaults matching PR #31 + den_video.config.yaml", () => {
    const cfg = resolveMediaPipelineSettingsFromEnv({});
    validateMediaPipelineSettings(cfg);
    expect(cfg.domains.media.screens.config.features.video_profile).toMatchObject({
      active: "shorts_9x16",
      width: 1080,
      height: 1920,
      fps: 30,
      min_s: 15,
      max_s: 45,
      hard_cap_s: 45,
      subtitles: true,
      strip_metadata: true,
    });
    expect(cfg.domains.media.screens.voice.features.tts_voice).toMatchObject({
      mode: "default",
      style_prefix: false,
    });
    expect(cfg.domains.media.screens.config.features.loudness).toMatchObject({
      target_lufs: -14,
      true_peak_limit_dbtp: -1.5,
    });
    expect(cfg.domains.publishing.screens.hitl_publish.features.x_publish).toEqual({
      dry_run: true,
      url_in_main_post: false,
    });
  });

  it("applies Twelve-Factor overrides for clone mode, reference paths, resolution profiles, subtitles, strip_metadata, and anonymity terms", () => {
    const cfg = resolveMediaPipelineSettingsFromEnv({
      DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__MODE: "clone",
      DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__FEMALE_REF_PATH: "voice/prep/f1.wav",
      DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__MALE_REF_PATH: "voice/prep/m1.wav",
      DEN_VIDEO_MEDIA__CONFIG__VIDEO_PROFILE__ACTIVE: "landscape_16x9",
      DEN_VIDEO_MEDIA__CONFIG__VIDEO_PROFILE__SUBTITLES: "false",
      DEN_VIDEO_MEDIA__CONFIG__VIDEO_PROFILE__STRIP_METADATA: "true",
      DEN_VIDEO_MEDIA__CONFIG__VIDEO_PROFILE__MIN_S: "16",
      DEN_VIDEO_MEDIA__CONFIG__VIDEO_PROFILE__MAX_S: "38",
      DEN_VIDEO_MEDIA__CONFIG__VIDEO_PROFILE__HARD_CAP_S: "42",
      DEN_VIDEO_MEDIA__CONFIG__LOUDNESS__TARGET_LUFS: "-15",
      DEN_VIDEO_MEDIA__CONFIG__LOUDNESS__TRUE_PEAK_LIMIT_DBTP: "-1.8",
      DEN_EDITORIAL_ANONYMITY_FORBIDDEN_TERMS: "alpha_term,beta_term",
    });
    validateMediaPipelineSettings(cfg);
    expect(cfg.domains.media.screens.voice.features.tts_voice).toMatchObject({
      mode: "clone",
      reference_paths: { female: "voice/prep/f1.wav", male: "voice/prep/m1.wav" },
    });
    expect(cfg.domains.media.screens.config.features.video_profile).toMatchObject({
      active: "landscape_16x9",
      width: 1280,
      height: 720,
      fps: 25,
      subtitles: false,
      strip_metadata: true,
      min_s: 16,
      max_s: 38,
      hard_cap_s: 42,
    });
    expect(cfg.domains.editorial.screens.config.features.anonymity).toEqual({
      forbidden_terms: ["alpha_term", "beta_term"],
    });
  });

  it("rejects path traversal in reference paths, unsupported voice modes/profiles, unsafe loudness targets, and inverted duration caps", async () => {
    expect(() =>
      resolveMediaPipelineSettingsFromEnv({
        DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__MODE: "invalid_mode",
      }),
    ).toThrow(MediaPipelineConfigError);

    expect(() =>
      resolveMediaPipelineSettingsFromEnv({
        DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__MODE: "clone",
        DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__FEMALE_REF_PATH: "../../etc/passwd",
      }),
    ).toThrow(MediaPipelineConfigError);

    expect(() =>
      resolveMediaPipelineSettingsFromEnv({
        DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__FEMALE_REF_PATH: "https://remote.example/ref.wav",
      }),
    ).toThrow(MediaPipelineConfigError);

    expect(() =>
      resolveMediaPipelineSettingsFromEnv({
        DEN_VIDEO_MEDIA__CONFIG__VIDEO_PROFILE__ACTIVE: "4k_ultra",
      }),
    ).toThrow(MediaPipelineConfigError);

    expect(() =>
      resolveMediaPipelineSettingsFromEnv({
        DEN_VIDEO_MEDIA__CONFIG__VIDEO_PROFILE__MIN_S: "40",
        DEN_VIDEO_MEDIA__CONFIG__VIDEO_PROFILE__MAX_S: "20",
      }),
    ).toThrow(MediaPipelineConfigError);

    const cfg = resolveMediaPipelineSettingsFromEnv({
      DEN_VIDEO_MEDIA__CONFIG__VIDEO_PROFILE__ACTIVE: "x_portrait_720x1280",
      DEN_VIDEO_MEDIA__CONFIG__VIDEO_PROFILE__MIN_S: "",
      DEN_VIDEO_MEDIA__CONFIG__VIDEO_PROFILE__MAX_S: "",
      DEN_VIDEO_EDITORIAL__STORY_PIPELINE__SCRIPT_5N1K__MIN_SECONDS: "18",
      DEN_VIDEO_EDITORIAL__STORY_PIPELINE__SCRIPT_5N1K__MAX_SECONDS: "40",
    });
    expect(cfg.domains.media.screens.config.features.video_profile).toMatchObject({
      active: "x_portrait_720x1280",
      min_s: 18,
      max_s: 40,
      hard_cap_s: 45,
    });
    expect(defaultMediaSettings.domains.media.screens.config.features.video_profile.active).toBe("shorts_9x16");

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "den99-unit-"));
    let workerCalls = 0;
    try {
      const svc = new MediaPipelineService(new FileMediaRunStore(path.join(dir, "runs")), {
        async run() {
          workerCalls += 1;
          return {};
        },
      });
      const tampered = resolveMediaPipelineSettingsFromEnv({});
      tampered.domains.media.screens.config.features.loudness.true_peak_limit_dbtp = 0.5;
      await expect(svc.start({ trigger: "manual", workDir: dir, settings: tampered })).rejects.toThrow(MediaPipelineConfigError);

      const livePublishAttempt = resolveMediaPipelineSettingsFromEnv({});
      livePublishAttempt.domains.publishing.screens.hitl_publish.features.x_publish.dry_run = false;
      expect(() => validateMediaPipelineSettings(livePublishAttempt)).toThrow(MediaPipelineConfigError);

      const missingPublishGuard = resolveMediaPipelineSettingsFromEnv({});
      delete (missingPublishGuard.domains.publishing.screens.hitl_publish.features as Record<string, unknown>).x_publish;
      expect(() => validateMediaPipelineSettings(missingPublishGuard)).toThrow(MediaPipelineConfigError);

      const badRefType = resolveMediaPipelineSettingsFromEnv({});
      (badRefType.domains.media.screens.voice.features.tts_voice as unknown as { reference_paths: unknown }).reference_paths = {
        female: 123,
      };
      expect(() => validateMediaPipelineSettings(badRefType)).toThrow(MediaPipelineConfigError);

      const outOfBoundsDuration = resolveMediaPipelineSettingsFromEnv({});
      outOfBoundsDuration.domains.media.screens.config.features.video_profile.min_s = 2;
      expect(() => validateMediaPipelineSettings(outOfBoundsDuration)).toThrow(MediaPipelineConfigError);

      expect(() =>
        resolveMediaPipelineSettingsFromEnv({
          DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__FEMALE_REF_PATH: "file:/etc/passwd",
        }),
      ).toThrow(MediaPipelineConfigError);

      expect(() =>
        resolveMediaPipelineSettingsFromEnv({
          DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__MALE_REF_PATH: "C:secret.wav",
        }),
      ).toThrow(MediaPipelineConfigError);

      expect(workerCalls).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
