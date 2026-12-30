@den @DEN-131 @UC-DEN-10 @p1 @regression
Feature: DEN-131 RSS feed HTTP 5xx circuit breaker and backup feed routing

  Scenario: Primary RSS feed exceeding HTTP 5xx threshold trips circuit breaker and routes to backup feed
    Given a news ingestion source with primary RSS feed "https://primary.ev.example/rss.xml" and backup feed "https://backup.ev.example/rss.xml"
    And the primary RSS feed returns HTTP 503 for 3 consecutive attempts
    When the DEN-131 RSS ingestion circuit breaker executes
    Then the primary feed endpoint is stored in the isolation collection with reason "RSS_CIRCUIT_BREAKER_TRIPPED"
    And outbox event "news.source.circuit_breaker_tripped.v1" is emitted
    And ingestion automatically routes to the secondary backup feed "https://backup.ev.example/rss.xml"

  Scenario: Open circuit bypasses primary and fails over past a throwing backup feed to the next healthy backup
    Given a news ingestion source with primary RSS feed "https://primary.ev.example/rss.xml" and backup feeds "https://backup-down.ev.example/rss.xml" then "https://backup-healthy.ev.example/rss.xml"
    And the primary RSS feed returns HTTP 503 for 3 consecutive attempts
    When the DEN-131 RSS ingestion circuit breaker executes with a throwing first backup feed
    Then ingestion bypasses the tripped primary feed and routes to "https://backup-healthy.ev.example/rss.xml"
