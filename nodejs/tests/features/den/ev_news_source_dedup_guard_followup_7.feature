@DEN-197 @UC-NEWS-02 @DEN-FS-02 @DEN-F02 @ba-mvp
Feature: EV news source deduplication and guardrail citation check: concurrency (follow-up 7)
  As the owner operating the DEN delivery stream
  I want EV news source deduplication and guardrail citation check: concurrency (follow-up 7)
  So that concurrent ingestion workers deduplicate EV news sources and enforce citation guardrails without race conditions or state corruption

  @p0 @happy
  Scenario: The service provides concurrency-safe atomic admission for EV news source deduplication and guardrail citation check
    Given the DEN concurrency dedup guard follows choreography reference "docs/README.md"
    When a valid concurrent domain request for "DEN-197" is processed
    Then the concurrency guard admits the source atomically and records an auditable outcome

  @p0 @negative
  Scenario: Duplicate or unverified source URL is quarantined before publishing
    Given a duplicate or unverified citation request for "DEN-197"
    When the DEN concurrency dedup guard validates the request
    Then it fails closed with concurrency guard error "UNVERIFIED_CITATION_DOMAIN" and zero state corruption

  @p0 @negative @concurrency
  Scenario: Concurrent submissions of the same canonical source URL admit exactly one and quarantine racers without state corruption
    Given 6 concurrent worker submissions racing on the same canonical EV news URL for "DEN-197"
    When all racing submissions are evaluated simultaneously by the DEN concurrency dedup guard
    Then exactly 1 submission is admitted and 5 racers are quarantined with zero state corruption

  @p0 @negative @concurrency
  Scenario: Overlapping concurrent batches acquire locks in deterministic order without deadlock and fail closed on conflict
    Given two overlapping batches in opposite canonical URL order for "DEN-197"
    When both batches are processed concurrently by the DEN concurrency dedup guard
    Then lock ordering completes without deadlock and exactly one batch commits atomically while the conflicting batch fails closed
