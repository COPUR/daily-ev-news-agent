@den @DEN-22 @PLAT-006
Feature: Restricted consumer executes approved scraper improvement implementation requests safely
  As a platform operator
  I want scraper.improvement.implementation.requested.v1 consumed idempotently inside an isolated worktree
  So that immutable patch artifacts and bounded test audit evidence are produced with zero deployment authority

  Scenario: Approved implementation event produces immutable SHA-256 patch and audit evidence, recovers stale crash claims, and blocks unsafe paths
    Given the restricted scraper improvement consumer is enabled with a durable inbox and isolated worktree adapter
    When it consumes a valid event once, replays the same event, recovers a stale crashed claim, and rejects a path outside approved targetAreas
    Then immutable patch evidence and bounded tests succeed without deployment authority and unsafe paths fail closed
