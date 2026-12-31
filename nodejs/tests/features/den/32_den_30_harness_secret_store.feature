@den @DEN-30 @kaneo-backlog @p2
Feature: DEN-30 [HARN-012] Scoped short-lived secret-store integration for editorial harness worker
  As the owner of the EV news platform
  I want the editorial harness worker to receive scoped, short-lived secrets from a managed store
  So that broad environment injection is eliminated and credential exposure is strictly bounded

  @happy
  Scenario: Editorial harness worker acquires a scoped short-lived secret from the managed store
    Given an editorial harness worker configured with a managed secret store for provider "openai"
    When the worker observes an approved article in shadow mode
    Then the LLM gateway receives the scoped short-lived secret instead of broad environment injection
    And the harness ledger records only redacted lease metadata with zero secret values

  @negative
  Scenario: Broad scope, excessive TTL, or unavailable managed store fails closed without env fallback
    Given an editorial harness worker configured with a managed secret store for provider "openai"
    When a secret lease is requested with an unauthorized scope "publishing:x" or excessive TTL 7200 seconds
    Then the request is rejected with an explicit secret-store policy error and no lease is cached
    When the managed secret store is unavailable during shadow observation
    Then the worker fails closed without falling back to broad environment credentials

  @idempotency
  Scenario: Re-running the worker reuses an active short-lived lease without issuing duplicates
    Given an editorial harness worker configured with a managed secret store for provider "openai"
    When the worker acquires a scoped secret twice within the active lease TTL
    Then the managed secret store is called once and both calls receive the same active lease
    When the lease expires or is revoked and the worker runs again
    Then a fresh short-lived lease is issued cleanly
