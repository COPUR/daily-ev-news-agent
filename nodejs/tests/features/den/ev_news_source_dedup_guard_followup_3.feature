@DEN-185 @UC-NEWS-02 @DEN-FS-02 @DEN-F02 @ba-mvp
Feature: EV news source deduplication and guardrail citation check: audit trail (follow-up 3)
  As the owner operating the DEN delivery stream
  I want EV news source deduplication and guardrail citation check: audit trail (follow-up 3)
  So that Daily EV news ingestion, curation, guardrails, and publishing choreography

  @p0 @happy
  Scenario: The service provides auditable state transitions for EV news source deduplication and guardrail citation check
    Given the DEN service domain follows choreography reference "docs/README.md"
    When a valid domain request for "DEN-185" is processed
    Then the operation completes atomically and records an auditable outcome

  @p0 @negative
  Scenario: Duplicate or unverified source URL is quarantined before publishing
    Given a malformed or out-of-policy request for "DEN-185"
    When the DEN domain validates the request
    Then it fails closed with an explicit error and zero state corruption

  @p0 @negative @audit
  Scenario: Invalid audit state transition and audit-chain tampering are detected and fail closed
    Given a verified audited source submission for "DEN-185"
    When an invalid audit state transition is attempted for "DEN-185"
    Then it fails closed with audit error "INVALID_STATE_TRANSITION" and preserves an intact hash-chained audit trail
