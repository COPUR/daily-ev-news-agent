@DEN-198 @UC-NEWS-02 @DEN-FS-02 @DEN-F02 @ba-mvp
Feature: EV news feed freshness SLA check and stale-article suppression: concurrency (follow-up 8)
  As the owner operating the DEN delivery stream
  I want EV news feed freshness SLA check and stale-article suppression: concurrency (follow-up 8)
  So that Daily EV news ingestion, curation, guardrails, and publishing choreography remains atomic and race-free under concurrent workers

  @p0 @happy
  Scenario: Concurrent EV news freshness SLA workers complete atomically with fencing tokens and versioned commits
    Given the DEN service domain follows choreography reference "docs/README.md"
    When a valid domain request for "DEN-198" is processed
    Then the operation completes atomically and records an auditable outcome

  @p0 @negative
  Scenario: Stale or missing-timestamp EV news article is suppressed with structured telemetry and zero partial state
    Given a malformed or out-of-policy request for "DEN-198"
    When the DEN domain validates the request
    Then it fails closed with an explicit error and zero state corruption

  @p0 @negative @concurrency
  Scenario: Concurrent version conflict and stale fencing token are rejected without corrupting committed fresh articles
    Given a committed freshness-verified digest for "DEN-198" with an active fencing token
    When a concurrent worker submits a stale version or expired fencing token for "DEN-198"
    Then it fails closed with concurrency error "VERSION_CONFLICT" and "FENCING_TOKEN_STALE" with zero state corruption

  @p0 @concurrency
  Scenario: Bounded concurrent batch evaluation enforces max in-flight bulkhead and isolates per-digest stale failures
    Given a mixed concurrent batch of fresh and stale digests for "DEN-198" with max in-flight 2
    When the DEN concurrency guard evaluates the batch concurrently
    Then peak in-flight concurrency never exceeds 2 and fresh digests commit while stale digests are suppressed
