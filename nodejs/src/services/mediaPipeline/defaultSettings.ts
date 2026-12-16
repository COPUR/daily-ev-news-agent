import type { MediaPipelineSettings } from "./types.js";

/** Dashboard-shaped defaults (domain → screen → feature). Secrets are never stored here. */
export const defaultMediaSettings: MediaPipelineSettings = {
  schema_version: 2,
  language: "tr",
  domains: {
    editorial: {
      screens: {
        config: {
          features: {
            brand: { name: "GÜNLÜK EV HABERLERİ", handle: "@steerF0cus" },
            tone: {
              emotions_available: ["heyecan", "müjde", "merak", "güven", "aciliyet", "nötr"],
              emotions_selected: ["heyecan", "müjde", "merak"],
              intensity: 0.7,
              facts_override_tone: true,
            },
          },
        },
        story_pipeline: {
          features: {
            dialogue: {
              enabled: true,
              format: "two_speaker_qa",
              roles: { anchor: "female_clone", questioner: "male_clone" },
              turn_order: ["questioner", "anchor"],
              max_turns: 12,
              max_question_words: 8,
              drop_optional_pairs_to_fit: true,
              min_turn_gap_ms: 160,
            },
            script_5n1k: { source_line: "Kaynak: RDW, ETSC, ecologie.gouv.fr" },
          },
        },
      },
    },
    media: {
      screens: {
        config: {
          features: {
            video_profile: { active: "shorts_9x16", hard_cap_s: 45, strip_metadata: true },
            loudness: { target_lufs: -14, true_peak_limit_dbtp: -1.5 },
            audio_qa: { pad_pre_ms: 120, pad_post_ms: 180, crossfade_ms: 30, max_atempo: 1.03 },
            background: {
              enabled: true,
              prefer: "video",
              darken: 0.55,
              ken_burns: { zoom_start: 1.0, zoom_end: 1.12, pan: "center" },
              safe_zone: { left: 120, right: 192, top: 240, bottom: 470 },
              renditions: ["shorts_9x16", "x_portrait_720x1280"],
            },
          },
        },
        voice: {
          features: {
            reference_cleanup: {
              enabled: true,
              vocal_separator: "htdemucs",
              denoise: ["deepfilternet", "rnnoise"],
              highpass_hz: 80,
              trim: "edges_only",
              transcribe: true,
              apply_light_denoise_on_output: true,
            },
            accent: { apply_via: "none", per_speaker: { female_clone: { language: "tr", accent: "tr-standard-istanbul" } } },
            dialect: { per_speaker: { female_clone: { dialect: "standard" } } },
            tts_voice: { style_prefix: false },
          },
        },
      },
    },
    publishing: {
      screens: {
        hitl_publish: {
          features: {
            x_publish: { dry_run: true, url_in_main_post: false },
          },
        },
      },
    },
  },
};
