@den @DEN-206 @p1 @e2e @regression
Feature: Repository anonymity and hygiene guardrail enforcement
  As a repository maintainer publishing open-source EV news automation
  I want automated hygiene checks to block personal-identity leaks, home paths, and external emails across docs, scripts, code, and Gherkin features
  So that public content stays strictly role-based without breaking locked grader artifacts or legitimate identifiers

  @happy
  Scenario: Tracked repository content passes anonymity and hygiene checks with locked checksums preserved
    Given the repository hygiene checker is configured to scan tracked text and Gherkin feature files
    When the repository anonymity and hygiene check runs against the tracked tree
    Then zero anonymity, external email, absolute home path, or secret findings are reported
    And every locked grader checksum in ".eval.sha256" remains verified

  @negative
  Scenario: Hygiene scanner rejects personal-identity literals, home paths, and external emails in docs and feature files
    Given candidate documentation and Gherkin feature content containing a personal-identity literal, a user home path, and a non-example email
    When the hygiene content scanner evaluates each candidate artifact
    Then each candidate is rejected with explicit anonymity rule identifiers

  @regression
  Scenario: Hygiene scanner permits organization identifiers, runner labels, and Turkish word infixes without false positives
    Given candidate documentation and Gherkin feature content using organization slugs, self-hosted runner labels, and Turkish words with benign infixes
    When the hygiene content scanner evaluates each benign candidate artifact
    Then zero anonymity findings are reported
    And the "@DEN-100" owner-authorized live publish step remains bound without personal-name text
