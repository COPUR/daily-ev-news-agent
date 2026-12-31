@den @DEN-21 @PLAT-004 @UC-DEN-BACKLOG @DEN-FS-BACKLOG @DEN-F-21
Feature: [PLAT-004] Reassess MongoDB sharding only after an activation gate is met
  As the platform owner for the DEN persistence boundary
  I want MongoDB sharding reassessment gated by measurable activation thresholds and an explicit ADR covering analyzeShardKey, query sampling, uniqueness, transactions, balancer, and failback
  So that replica-set persistence remains authoritative until measured scale justifies sharded-cluster complexity

  @happy
  Scenario: Sharding stays deferred when activation gates are unmet and becomes eligible only after all gates and six governance pillars pass
    Given the repository MongoDB distribution policy with 57 classified collections and 17 deferred candidates
    When a sharding reassessment runs for candidate "cpo_comparison_lines" with unmet activation gates and then with all activation gates and six governance pillars satisfied
    Then the unmet run keeps sharding deferred on "replica-set" with explicit unmet gates
    And the satisfied run validates analyzeShardKey, query sampling, uniqueness, transactions, balancer, failback, and ADR-0023 without self-approval

  @negative
  Scenario: Invalid, non-candidate, or self-approved sharding reassessment inputs fail closed without partial state
    Given a clean sharding reassessment store
    When invalid reassessment inputs for an unsharded collection, an excessive query sampling rate, or an automated self-approval are submitted
    Then each invalid request fails closed with an explicit ShardingReassessmentError and zero records are persisted

  @idempotency
  Scenario: Re-running the same sharding reassessment produces an identical digest without duplicate records
    Given a sharding reassessment for candidate "cpo_comparison_lines" has already been recorded
    When the identical reassessment request is executed again
    Then the second execution returns the exact same decisionDigest with deduplicated true and zero duplicate records
