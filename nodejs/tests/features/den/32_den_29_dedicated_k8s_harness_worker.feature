@den @DEN-29 @HARN-011 @p2
Feature: DEN-29 Dedicated Kubernetes worker for editorial AI harness

  Scenario: Dedicated Kubernetes worker runs bounded shadow observations idempotently against the MongoDB replica set
    Given a validated editorial harness worker configuration with capacity approval, owner approval, and MongoDB replica-set enforcement
    And pending ranked pipeline observations waiting for editorial harness shadow processing
    When the dedicated editorial harness worker executes a leased processing cycle
    Then the worker acquires the MongoDB runtime lease and records redacted shadow observations once per pipeline run
    When the same processing cycle runs again for already-observed pipeline runs
    Then no duplicate harness run is created and the result remains idempotent

  Scenario: Incomplete approval or replica-set configuration fails closed without partial state
    Given an editorial harness worker configuration missing capacity approval or replica-set enforcement
    When the dedicated editorial harness worker attempts to execute a cycle
    Then execution fails closed with a configuration error and zero queue reads or ledger writes occur

  Scenario: Runtime kill switch disables the worker cleanly without data loss
    Given a dedicated editorial harness worker with the runtime kill switch disabled
    When the worker executes a cycle
    Then it exits cleanly with disabled status and zero model or ledger mutations

  Scenario: Dedicated Kubernetes overlay isolates editorial-harness-worker with strict security and egress policy
    Given the Kubernetes kustomize overlay for editorial-harness-worker
    When the rendered manifests are validated against HARN-011 isolation rules
    Then the worker deploys separately on the MongoDB HA replica-set overlay with HPA, non-root read-only filesystem, distinct ServiceAccount without token mount, and strict egress allowlist only
