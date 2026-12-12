export default {
  paths: ["tests/features/den/**/*.feature"],
  import: [
    "tests/acceptance/support/world.ts",
    "tests/acceptance/steps/common.steps.ts",
    "tests/acceptance/steps/den.steps.ts",
    "tests/acceptance/steps/den_ui_journey.steps.ts",
    "tests/acceptance/steps/den_j7_approve.steps.ts",
    "tests/acceptance/steps/den_media_config.steps.ts",
    "tests/acceptance/steps/den_vault.steps.ts",
    "tests/acceptance/steps/den_105_thematic_assets.steps.ts",
    "tests/acceptance/steps/den_106_background_compositing.steps.ts",
    "tests/acceptance/steps/den_101_tone_emotion.steps.ts",
    "tests/acceptance/steps/den_102_dialogue_script.steps.ts",
    "tests/acceptance/steps/den_103_two_voice_tts_fidelity.steps.ts",
    "tests/acceptance/steps/den_104_anti_clipping_audio_qa.steps.ts",
    "tests/acceptance/steps/den_59_ai_video_shorts_publishers.steps.ts",
  ],
  format: [
    "progress",
    "json:reports/cucumber.json",
    "junit:reports/junit.xml",
  ],
};
