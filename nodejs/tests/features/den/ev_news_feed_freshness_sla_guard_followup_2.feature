@DEN-182 @UC-NEWS-02 @DEN-FS-02 @DEN-F02 @ba-mvp
Feature: EV news feed freshness SLA check and stale-article suppression: idempotency (follow-up 2)
  As the owner operating the DEN delivery stream
  I want EV news feed freshness SLA check and stale-article suppression: idempotency (follow-up 2)
  So that Daily EV news ingestion, curation, guardrails, and publishing choreography

  @p0 @happy
  Scenario: The service provides idempotent handling of repeated requests for EV news feed freshness SLA check and stale-article suppression
    Given the DEN service domain follows choreography reference "docs/README.md"
    When a valid domain request for "DEN-182" is processed
    Then the operation completes atomically and records an auditable outcome

  @p0 @negative
  Scenario: Stale or missing-timestamp EV news article is suppressed with structured audit telemetry
    Given a malformed or out-of-policy request for "DEN-182"
    When the DEN domain validates the request
    Then it fails closed with an explicit error and zero state corruption

  @p0 @negative @idempotency
  Scenario: Reusing a freshness SLA idempotency key with a conflicting payload is rejected without state corruption
    Given a conflicting freshness payload reuse for "DEN-182" idempotency key "idem-den-182-conflict"
    When the DEN domain validates the request
    Then it fails closed with freshness idempotency error "IDEMPOTENCY_KEY_CONFLICT" and zero state corruption
