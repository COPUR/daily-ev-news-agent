@den @DEN-211 @UC-NEWS-02 @DEN-FS-02 @DEN-F02 @ba-mvp
Feature: EV news feed freshness SLA check and stale-article suppression: recovery (follow-up 10)
  As an operator running the daily EV news ingestion and curation pipeline
  I want freshness SLA evaluation and stale-article suppression to recover deterministically from transient downstream store failures
  So that stale or undated EV news articles stay suppressed without data corruption or duplicate audit writes

  @p0 @happy @recovery
  Scenario: Transient downstream store failure during EV news feed freshness SLA evaluation recovers with bounded retry and suppresses stale articles
    Given an EV news feed freshness SLA recovery guard configured with a 24 hour SLA window, max 3 retry attempts, and a circuit breaker threshold of 3
    And a candidate EV news digest containing 2 fresh articles and 2 stale or missing-timestamp articles
    When the downstream suppression audit store suffers 2 transient failures before recovering on attempt 3
    Then freshness SLA evaluation recovers atomically, admits the 2 fresh articles, suppresses the 2 stale or missing-timestamp articles, and records structured recovery and suppression audit telemetry

  @p0 @negative @fail-closed
  Scenario: Exhausted downstream retries or out-of-policy freshness requests fail closed with explicit recovery error and zero state corruption
    Given an EV news feed freshness SLA recovery guard configured with a 24 hour SLA window, max 2 retry attempts, and a circuit breaker threshold of 2
    When the downstream suppression audit store fails continuously beyond the retry budget or receives a malformed digest with prototype pollution
    Then freshness SLA evaluation fails closed with an explicit recovery error code, transitions the circuit breaker to open, and persists zero partial or corrupted suppression state

  @p0 @idempotency @recovery
  Scenario: Replaying a recovered freshness SLA evaluation with the same idempotency key after worker restart yields identical decisions without duplicate audit writes
    Given an EV news feed freshness SLA recovery guard that already completed digest evaluation for idempotency key "digest-recovery-2027-01-02"
    When the same digest evaluation request is replayed after a simulated worker restart
    Then the guard returns the cached deterministic freshness decision with deduplicated flag true and zero duplicate audit writes

  @p1 @recovery @circuit-breaker
  Scenario: Open freshness recovery circuit breaker transitions through half-open probe back to closed after cooldown elapses
    Given an EV news feed freshness SLA recovery guard whose circuit breaker is open after consecutive downstream failures
    When the recovery cooldown elapses and a healthy freshness SLA probe succeeds
    Then the circuit breaker transitions from half-open back to closed and resumes atomic freshness SLA evaluation
