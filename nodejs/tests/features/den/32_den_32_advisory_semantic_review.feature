@den @DEN-32 @ENG-005
Feature: ENG-005 Scoped non-blocking advisory semantic review after deterministic checks
  As an engineering harness maintainer
  I want a scoped, non-blocking model review that identifies semantic duplication and overengineering after deterministic checks pass
  So that contributors receive actionable advisory feedback without blocking deterministic CI or mutating repository state

  @happy
  Scenario: Scoped advisory review identifies semantic duplication and overengineering after deterministic checks pass
    Given deterministic checks have passed for a bounded code scope
    When the advisory semantic review runs through the tool-free LLM gateway
    Then the review completes with advisory non-blocking status and identifies semantic duplication and overengineering findings
    And every reported finding references only files within the approved review scope

  @negative
  Scenario: Advisory review skips when deterministic checks fail and fails closed on invalid scope
    Given deterministic checks have failed for a code scope
    When the advisory semantic review is requested
    Then the review is skipped without calling the model and remains non-blocking
    When an invalid scope with path traversal or secret-like content is submitted
    Then the review rejects the input with an explicit error and writes no partial state

  @idempotency
  Scenario: Re-running advisory semantic review on the same scope is idempotent and non-blocking on provider outage
    Given an advisory semantic review has already completed for a bounded scope
    When the same review runs again with identical inputs
    Then the cached advisory report is returned without duplicate model calls or duplicate records
    When a new scope encounters a model provider outage in non-blocking mode
    Then the review degrades to advisory unavailable without throwing or blocking
