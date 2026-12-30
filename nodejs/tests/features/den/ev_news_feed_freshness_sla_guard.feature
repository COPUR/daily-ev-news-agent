@DEN-137 @UC-NEWS-02 @DEN-FS-02 @DEN-F02 @ba-mvp
Feature: EV news feed freshness SLA check and stale-article suppression
  As the owner operating the DEN delivery stream
  I want EV news feed freshness SLA check and stale-article suppression
  So that Daily EV news ingestion, curation, guardrails, and publishing choreography

  @p0 @happy
  Scenario: Daily EV news digest selects only articles within the configured freshness window with verified timestamps
    Given the DEN service domain follows choreography reference "docs/README.md"
    When a valid domain request for "DEN-137" is processed
    Then the operation completes atomically and records an auditable outcome

  @p0 @negative
  Scenario: Stale or missing-timestamp EV news article is suppressed with structured audit telemetry
    Given a malformed or out-of-policy request for "DEN-137"
    When the DEN domain validates the request
    Then it fails closed with an explicit error and zero state corruption

  @p0 @negative
  Scenario: Future-skewed EV news article timestamp is suppressed without partial selection
    Given a future-skewed timestamp request for "DEN-137"
    When the DEN domain validates the request
    Then it fails closed with freshness error "FUTURE_TIMESTAMP" and zero state corruption
