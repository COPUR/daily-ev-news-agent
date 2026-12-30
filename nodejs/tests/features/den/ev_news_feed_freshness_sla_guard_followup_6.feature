@DEN-194 @UC-NEWS-02 @DEN-FS-02 @DEN-F02 @ba-mvp
Feature: EV news feed freshness SLA check and stale-article suppression: input validation (follow-up 6)
  As the owner operating the DEN delivery stream
  I want EV news feed freshness SLA check and stale-article suppression: input validation (follow-up 6)
  So that Daily EV news ingestion, curation, guardrails, and publishing choreography

  @p0 @happy
  Scenario: The service provides validation of malformed input for EV news feed freshness SLA check and stale-article suppression
    Given the DEN service domain follows choreography reference "docs/README.md"
    When a valid domain request for "DEN-194" is processed
    Then the operation completes atomically and records an auditable outcome

  @p0 @negative
  Scenario: Stale or missing-timestamp EV news article is suppressed with structured audit telemetry
    Given a malformed or out-of-policy request for "DEN-194"
    When the DEN domain validates the request
    Then it fails closed with an explicit error and zero state corruption

  @p0 @negative @input-validation
  Scenario: Untrusted digest payload with script injection or prototype pollution fails closed without state corruption
    Given an untrusted malformed digest payload for "DEN-194" with injected script markup
    When the DEN domain validates the request
    Then it fails closed with freshness validation error "INVALID_TITLE" and zero state corruption
