# GAP: Implementation tracked under Kaneo card DEN-19 (PLAT-003); replaces generic backlog boilerplate to clear DEBT-DEN-CA98A3BF
@DEN-19 @PLAT-003 @UC-DEN-BACKLOG @DEN-FS-BACKLOG @DEN-F-19 @gap
Feature: Catalog projection dispatcher failure recovery, rebuild, and stale-event version protection drills
  As a platform reliability engineer operating catalog read projections
  I want repeatable drills for Redis and Elasticsearch projection loss, rebuild, and out-of-order replay
  So that MongoDB remains authoritative and stale catalog events can never overwrite newer product revisions

  @happy
  Scenario: Catalog projections recover from Redis and Elasticsearch loss by rebuilding from MongoDB authority
    Given authoritative catalog product "prod-ev-charger-42" exists at aggregateVersion 5 in MongoDB
    When Redis and Elasticsearch projection stores suffer an outage and the projection rebuild drill replays from MongoDB
    Then both Redis and Elasticsearch projections converge on aggregateVersion 5 matching the authoritative product document

  @negative
  Scenario: Stale out-of-order catalog events are rejected without regressing projected product state
    Given catalog product "prod-ev-charger-42" is already projected at aggregateVersion 5 in Redis and Elasticsearch
    When a delayed catalog.product.changed event arrives carrying aggregateVersion 3
    Then the stale event is rejected or ignored by version guard checks and both projections remain at aggregateVersion 5

  @idempotency
  Scenario: Replaying an already applied catalog projection event leaves derived stores unchanged
    Given catalog product "prod-ev-charger-42" at aggregateVersion 5 has already been projected once
    When the same catalog.product.changed event for aggregateVersion 5 is replayed by the projection dispatcher
    Then projection state remains at aggregateVersion 5 with zero duplicate index entries or conflicting version counters
