@den @DEN-28 @ARCH-001
Feature: Gate G0 feasibility evaluation and read-only pilot for Go-native AWS serverless architecture
  As the owner of the DEN platform architecture
  I want Gate G0 evidence and the read-only EPDK/CPO pilot evaluated deterministically without introducing a second authority
  So that repository creation can be approved or deferred with measured workload, cost, DDD ownership, and recovery evidence

  @happy
  Scenario: Complete Gate G0 evidence and read-only pilot evaluate cleanly with Node/MongoDB retained as sole authority
    Given the canonical Gate G0 evidence baseline and read-only EPDK pilot dataset are loaded
    When the Gate G0 feasibility evaluator and read-only pilot execute
    Then all seven Gate G0 pillars pass verification with Node/MongoDB as the sole business authority
    And the read-only EPDK pilot returns integer minor-unit tariffs without mutating authority

  @negative
  Scenario: Incomplete capability disposition, dual-writer ownership, or unproven rollback fencing fails closed
    Given a Gate G0 submission with an omitted route disposition, a dual-writer context, or unproven rollback fencing
    When the Gate G0 feasibility evaluator validates that submission
    Then it is rejected with explicit validation errors and no decision artifact is emitted

  @idempotency
  Scenario: Re-running Gate G0 evaluation with identical inputs produces the same deterministic digest
    Given the canonical Gate G0 evidence baseline is evaluated once
    When the same Gate G0 evaluation runs a second time
    Then the resulting decision, metrics, and SHA-256 evidence digest are identical with no duplicate artifacts
