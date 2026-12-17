@den @DEN-72 @p1 @e2e
Feature: DEN-72 Autonomous comment replies behind the human-approval gate

  Scenario: Safe EV technical comments draft replies in dry-run while sensitive comments escalate to human review
    Given incoming comments across X and YouTube mixing technical EV questions, PII, and abuse
    When the DEN-72 comment reply pipeline runs in dry-run approval mode
    Then safe technical comments receive bounded drafted replies without live dispatch
    And sensitive, abusive, or PII-bearing comments escalate to human review with zero LLM draft or outbound post

  Scenario: DEN-62 approval gate, per-platform rate limits, daily cap, and kill-switch protect live reply dispatch
    Given a drafted DEN-72 comment reply queue with dry-run disabled
    When dispatch runs without DEN-62 operator approval
    Then live comment reply dispatch is denied with zero outbound API calls and held audit telemetry
    When dispatch runs with explicit DEN-62 approval and an enabled channel within rate and daily caps
    Then approved replies dispatch idempotently through the official API transport with full audit and outbox trail
