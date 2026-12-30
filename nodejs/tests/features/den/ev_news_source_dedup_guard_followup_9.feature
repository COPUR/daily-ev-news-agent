@DEN-199 @UC-NEWS-02 @DEN-FS-02 @DEN-F02 @ba-mvp
Feature: EV news source deduplication and guardrail citation check: recovery (follow-up 9)
  As the owner operating the DEN delivery stream
  I want EV news source deduplication and guardrail citation check: recovery (follow-up 9)
  So that Daily EV news ingestion, curation, guardrails, and publishing choreography

  @p0 @happy
  Scenario: The service provides recovery from transient downstream failures for EV news source deduplication and guardrail citation check
    Given the DEN service domain follows choreography reference "docs/README.md"
    When a valid domain request for "DEN-199" is processed
    Then the operation completes atomically and records an auditable outcome

  @p0 @negative
  Scenario: Duplicate or unverified source URL is quarantined before publishing
    Given a malformed or out-of-policy request for "DEN-199"
    When the DEN domain validates the request
    Then it fails closed with an explicit error and zero state corruption

  @p0 @happy @recovery
  Scenario: Transient downstream store and outbox failures recover via bounded retry and idempotency
    Given the DEN service domain follows choreography reference "docs/README.md"
    And the downstream store and outbox fail transiently before recovering for "DEN-199"
    When a valid domain request for "DEN-199" is processed
    Then the operation recovers atomically within the retry budget and records recovery telemetry

  @p0 @negative @recovery
  Scenario: Exhausted downstream recovery rolls back staged admission and opens the circuit breaker
    Given the DEN service domain follows choreography reference "docs/README.md"
    And the downstream outbox remains unavailable beyond the retry budget for "DEN-199"
    When the DEN domain validates the request
    Then it fails closed with recovery error "RECOVERY_EXHAUSTED" and zero state corruption
    And a subsequent request fails fast with circuit error "CIRCUIT_OPEN" until cooldown elapses
