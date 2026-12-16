@DEN @DEN-J4 @DEN-118 @publishing
Feature: Transactional Shorts outbox and idempotency persistence
  As an EV News operator
  I want Shorts outbox emission and idempotency receipt recording committed in one MongoDB transaction
  So that crashes or partial failures never leave duplicate dispatches or missing outbox events

  Scenario: Atomic outbox and idempotency persistence
    Given a MongoDB-backed Shorts idempotency and outbox repository
    When Shorts dispatch persists its receipt and outbox event in one transaction
    Then both records commit atomically or roll back together on failure
