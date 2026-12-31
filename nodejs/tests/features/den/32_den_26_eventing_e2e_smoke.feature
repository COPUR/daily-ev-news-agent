@den @DEN-26 @PLAT-010 @p1 @eventing
Feature: End-to-end Kafka eventing smoke proves single authoritative effect under redelivery and crash recovery
  As a platform operator running the DEN eventing CI gate
  I want the Kafka topology smoke extended to exercise business mutation, outbox dispatch, consume, duplicate delivery, crash-after-effect recovery, and dead-letter replay
  So that CI proves exactly one authoritative effect under redelivery and retains replay and audit evidence

  @happy @e2e
  Scenario: Business mutation, outbox dispatch, crash-after-effect recovery, and duplicate delivery produce exactly one authoritative effect
    Given an authoritative EV news pipeline operation mutation backed by transactional outbox and durable consumer inbox
    When the mutation commits to the outbox, dispatches to Kafka, crashes after applying the effect before offset commit, recovers on broker redelivery, and receives a duplicate Kafka message
    Then exactly one authoritative effect is persisted across initial apply, crash redelivery, and duplicate delivery
    And immutable consumer audit evidence records initial apply, crash redelivery deduplication, and duplicate suppression

  @idempotency @replay
  Scenario: Dead-lettered outbox event replays with audit trail and applies once under redelivery
    Given an outbox event that exhausts retry attempts and enters the dead-letter queue
    When an operator replays the dead-letter event, dispatches it to Kafka, consumes it once, and receives a duplicate delivery
    Then the dead-letter status transitions to resolved with a persisted replay audit record
    And exactly one authoritative effect is applied for the replayed event

  @negative
  Scenario: Invalid event envelopes and incomplete mutations fail closed with zero partial state
    Given a malformed event envelope missing required correlation or idempotency fields
    When the idempotent consumer validates the untrusted broker payload
    Then the payload is rejected with an explicit validation error and zero inbox or business state is written

  @ci-contract
  Scenario: Eventing CI job executes the end-to-end proof and retains replay and audit evidence artifacts
    Given the GitHub Actions workflow ".github/workflows/ci.yml" eventing-smoke job
    When the eventing CI contract is audited
    Then the eventing-smoke job runs the end-to-end eventing smoke command against MongoDB replica set and Kafka
    And the job uploads the structured replay and audit evidence artifact alongside runtime logs
