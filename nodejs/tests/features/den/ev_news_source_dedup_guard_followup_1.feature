@DEN-179 @UC-NEWS-02 @DEN-FS-02 @DEN-F02 @ba-mvp
Feature: EV news source deduplication and guardrail citation check: idempotency (follow-up 1)
  As the owner operating the DEN delivery stream
  I want EV news source deduplication and guardrail citation check: idempotency (follow-up 1)
  So that Daily EV news ingestion, curation, guardrails, and publishing choreography

  @p0 @happy
  Scenario: The service provides idempotent handling of repeated requests for EV news source deduplication and guardrail citation check
    Given the DEN service domain follows choreography reference "docs/README.md"
    When a valid domain request for "DEN-179" is processed
    Then the operation completes atomically and records an auditable outcome

  @p0 @negative
  Scenario: Duplicate or unverified source URL is quarantined before publishing
    Given a malformed or out-of-policy request for "DEN-179"
    When the DEN domain validates the request
    Then it fails closed with an explicit error and zero state corruption

  @p0 @negative @idempotency
  Scenario: Reusing an idempotency key with a conflicting payload is rejected without state corruption
    Given a conflicting payload reuse for "DEN-179" idempotency key "idem-den-179-conflict"
    When the DEN domain validates the request
    Then it fails closed with idempotency error "IDEMPOTENCY_KEY_CONFLICT" and zero state corruption
