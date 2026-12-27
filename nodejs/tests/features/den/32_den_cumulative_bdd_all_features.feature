@mvp @den @UC-DEN-01 @p0 @regression
Feature: Cumulative DEN BDD gate executes every feature file and ADM scenario with zero skips

  Scenario: CI cumulative BDD suite runs all DEN domain and ADM feature files
    Given the DEN cumulative BDD runner loads all feature files including ADM specifications
    When the cumulative BDD suite executes in CI
    Then every feature file and every scenario executes with status passed
    And zero scenarios are skipped, pending, or undefined in cucumber.json
    And the latest MVP regression manifest records every feature and test_den_cumulative_bdd_locked.mjs as PASS

  Scenario: Cumulative gate rejects skipped or unexecuted scenarios
    Given a cumulative BDD run emits a cucumber.json report with a skipped or undefined scenario
    When the CI manifest and BDD report verifier evaluates the run
    Then the CI gate fails with a non-zero exit code
