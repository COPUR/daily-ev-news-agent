@den @DEN-31 @p3 @kaneo-backlog
Feature: DEN-31 [HARN-013] Shared inference plane
  As the owner of the DEN platform
  I want an internal vLLM, KServe, or llm-d shared inference plane introduced only with measured GPU or multi-model demand
  So that inference infrastructure scales only on verified evidence while preserving the model-neutral LLM gateway contract

  @happy
  Scenario: Measured GPU or multi-model demand admits an internal shared inference plane and routes through the LLM gateway
    Given a deferred DEN-31 shared inference plane backed by the model-neutral LLM gateway
    When an operator submits verified 14-day GPU and multi-model demand measurements for an internal vllm endpoint
    Then the shared inference plane is admitted and activated for the approved internal models
    And executing a tool-free editorial task routes through the LLM gateway to the internal shared inference endpoint

  @negative
  Scenario: Missing demand evidence, invalid measurements, or public endpoints fail closed with zero partial state
    Given a deferred DEN-31 shared inference plane backed by the model-neutral LLM gateway
    When an operator attempts activation with low demand below GPU and multi-model thresholds
    Then activation is rejected with an explicit demand-not-met error and the plane remains deferred
    When an operator attempts activation with a public internet inference endpoint
    Then activation is rejected with an explicit endpoint-policy error and zero partial state is written

  @idempotency
  Scenario: Re-running DEN-31 activation with identical measurements does not duplicate state or audit records
    Given a deferred DEN-31 shared inference plane backed by the model-neutral LLM gateway
    When an operator submits verified 14-day GPU and multi-model demand measurements for an internal vllm endpoint
    And the same DEN-31 activation request runs a second time
    Then the returned verdict is unchanged and no duplicate state or audit record is created
