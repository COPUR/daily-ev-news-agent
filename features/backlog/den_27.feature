# GAP: Implementation tracked under Kaneo card DEN-27 (PLAT-011); replaces generic backlog boilerplate to clear DEBT-DEN-9644C932
@DEN-27 @PLAT-011 @UC-DEN-BACKLOG @DEN-FS-BACKLOG @DEN-F-27 @gap
Feature: Explicit schemaVersion and aggregateVersion event envelope contract (ADR-0001 / PLAT-011)
  As a platform architect admitting external event consumers
  I want canonical envelopes to separate schemaVersion from aggregateVersion with deterministic legacy translation
  So that consumers never confuse contract schema versions with aggregate revisions during overlap or cutover

  @happy
  Scenario: Producers emit explicit schemaVersion and aggregateVersion and legacy envelopes translate deterministically
    Given the ADR-0001 event contract registry is loaded with compatibility fixtures for all registered producers
    When producers emit catalog product version 4 and ingestion contract version 1 events and legacy fixtures are translated in overlap mode
    Then catalog events carry schemaVersion 1 with aggregateVersion 4 and non-aggregate events carry schemaVersion 1 with null aggregateVersion
    And wire serialization omits the deprecated version field in strict mode and admits external consumers that declare explicit version support

  @negative
  Scenario: Ambiguous, unsupported, or deprecated legacy envelopes fail closed without mutating outbox state
    Given an outbox repository with zero recorded events and strict envelope enforcement configured
    When invalid envelopes with conflicting legacy versions, missing catalog aggregateVersion, unregistered topics, or legacy-only payloads in strict mode are submitted
    Then every invalid envelope is rejected with an explicit EventEnvelopeContractError code
    And zero partial outbox documents are written and unready external consumers are denied admission

  @idempotency
  Scenario: Re-translating migrated envelopes and replaying outbox dispatch preserve identical version metadata without duplicates
    Given a legacy catalog event at version 7 and a legacy ingestion event at version 1 translated into canonical envelopes
    When each translated envelope is re-translated and enqueued to the outbox a second time with the same idempotency key
    Then both runs yield identical schemaVersion, aggregateVersion, eventId, and idempotencyKey without duplicate outbox entries
