@DEN-140 @UC-NEWS-02 @DEN-FS-02 @DEN-F02 @ba-mvp
Feature: EV news source deduplication and guardrail citation check
  As the owner operating the DEN delivery stream
  I want EV news source deduplication and guardrail citation check
  So that Daily EV news ingestion, curation, guardrails, and publishing choreography

  @p0 @happy
  Scenario: Curated EV news digest publishes unique articles with verified source URLs
    Given the DEN service domain follows choreography reference "docs/README.md"
    When a valid domain request for "DEN-140" is processed
    Then the operation completes atomically and records an auditable outcome

  @p0 @negative
  Scenario: Duplicate or unverified source URL is quarantined before publishing
    Given a malformed or out-of-policy request for "DEN-140"
    When the DEN domain validates the request
    Then it fails closed with an explicit error and zero state corruption
