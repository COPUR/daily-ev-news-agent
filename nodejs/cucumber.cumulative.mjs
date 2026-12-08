export default {
  paths: [
    "tests/features/den/01_collect_news.feature",
    "tests/features/den/02_newsletter_and_x_thread.feature",
    "tests/features/den/10_den_j7_approve.feature",
    "tests/features/den/00_mvp_operator_journey.feature",
  ],
  import: [
    "tests/acceptance/support/world.ts",
    "tests/acceptance/steps/common.steps.ts",
    "tests/acceptance/steps/den.steps.ts",
    "tests/acceptance/steps/den_ui_journey.steps.ts",
    "tests/acceptance/steps/den_j7_approve.steps.ts",
  ],
  format: [
    "progress",
    "json:reports/cucumber.json",
    "junit:reports/junit.xml",
  ],
};
