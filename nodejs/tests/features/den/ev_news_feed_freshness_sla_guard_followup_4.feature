@DEN-188 @UC-NEWS-02 @DEN-FS-02 @DEN-F02 @ba-mvp
Feature: EV news feed freshness SLA check and stale-article suppression: audit trail (follow-up 4)
  As the owner operating the DEN delivery stream
  I want EV news feed freshness SLA check and stale-article suppression: audit trail (follow-up 4)
  So that Daily EV news ingestion, curation, guardrails, and publishing choreography

  @p0 @happy
  Scenario: The service provides auditable state transitions for EV news feed freshness SLA check and stale-article suppression
    Given the DEN service domain follows choreography reference "docs/README.md"
    When a valid domain request for "DEN-188" is processed
    Then the operation completes atomically and records an auditable outcome

  @p0 @negative
  Scenario: Stale or missing-timestamp EV news article is suppressed with structured audit telemetry
    Given a malformed or out-of-policy request for "DEN-188"
    When the DEN domain validates the request
    Then it fails closed with an explicit error and zero state corruption

  @p0 @negative @audit
  Scenario: Invalid freshness SLA state transition is rejected while preserving an intact hash-chained audit trail
    Given a published freshness-verified digest for "DEN-188"
    When an invalid freshness SLA state transition is attempted for "DEN-188"
    Then it fails closed with freshness audit error "INVALID_STATE_TRANSITION" and preserves an intact hash-chained audit trail
