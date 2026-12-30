@DEN-191 @UC-NEWS-02 @DEN-FS-02 @DEN-F02 @ba-mvp
Feature: EV news source deduplication and guardrail citation check: input validation (follow-up 5)
  As the owner operating the DEN delivery stream
  I want EV news source deduplication and guardrail citation check: input validation (follow-up 5)
  So that Daily EV news ingestion, curation, guardrails, and publishing choreography

  @p0 @happy
  Scenario: The service provides validation of malformed input for EV news source deduplication and guardrail citation check
    Given the DEN service domain follows choreography reference "docs/README.md"
    When a valid domain request for "DEN-191" is processed
    Then the operation completes atomically and records an auditable outcome

  @p0 @negative
  Scenario: Duplicate or unverified source URL is quarantined before publishing
    Given a malformed or out-of-policy request for "DEN-191"
    When the DEN domain validates the request
    Then it fails closed with an explicit error and zero state corruption

  @p0 @negative @input-validation
  Scenario: Untrusted payload with script injection or oversized fields fails closed without state corruption
    Given an untrusted malformed payload for "DEN-191" with injected script markup
    When the DEN domain validates the request
    Then it fails closed with validation error "INVALID_TITLE" and zero state corruption
