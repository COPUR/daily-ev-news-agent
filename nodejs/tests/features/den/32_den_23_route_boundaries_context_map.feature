@den @DEN-23 @DDD-EDA-029 @kaneo-backlog
Feature: Remove direct Mongoose/model access from legacy HTTP routes and enforce machine-readable context map
  As the architecture owner of the DEN platform
  I want every HTTP route to invoke bounded application command and query ports without direct MongoDB or Mongoose imports
  And I want the machine-readable context map and boundary guardrails to reject direct infrastructure/mongodb and cross-context persistence imports
  So that hexagonal boundaries are enforced automatically in CI with zero route bypasses

  @happy
  Scenario: Every HTTP route uses application ports and the machine-readable context map passes cleanly
    Given the repository architecture boundaries and machine-readable context map are loaded
    When the DEN-23 boundary and context-map guardrails scan the repository
    Then no HTTP route imports mongoose, mongodb, or infrastructure/mongodb directly
    And the route boundary rules contain zero route allowlist bypasses
    And the machine-readable context map assigns every registered Mongoose collection to exactly one bounded context

  @negative
  Scenario: Direct route persistence imports, cross-context persistence imports, and unmapped collections fail closed
    Given synthetic boundary fixtures violating route persistence, cross-context persistence, and collection ownership rules
    When the DEN-23 boundary and context-map guardrails evaluate the synthetic fixtures
    Then direct route imports of mongoose and infrastructure/mongodb are rejected
    And cross-context persistence module imports are rejected
    And unassigned or duplicate Mongoose collections in the context map are rejected

  @idempotency
  Scenario: Re-running the DEN-23 architecture boundary and context-map evaluation is deterministic and side-effect free
    Given the repository architecture boundaries and machine-readable context map are loaded
    When the DEN-23 boundary and context-map guardrails run twice consecutively
    Then both evaluations produce identical zero-violation summaries without duplicating state
