@den @DEN-132 @UC-DEN-10 @p1 @regression
Feature: DEN-132 HTTP 429 adaptive rate-limit backoff for external RSS sources

  Scenario: HTTP 429 with Retry-After header stores THROTTLED state, emits event, and pauses host requests
    Given an external RSS source at "https://feeds.ev.example/rss.xml"
    And the external RSS host responds with HTTP 429 and Retry-After "120"
    When the DEN-132 RSS ingestion rate-limit backoff handler executes
    Then the backoff state is stored in the rate-limit collection with status "THROTTLED" and an expiration timestamp
    And rate-limit outbox event "news.source.rate_limit_throttled.v1" is emitted
    And subsequent requests to host "feeds.ev.example" are paused until the backoff window expires

  Scenario: HTTP 429 with HTTP-date Retry-After isolates only the throttled host
    Given an external RSS source at "https://Feeds.EV.Example/rss.xml"
    And the external RSS host responds with HTTP 429 and Retry-After "Mon, 28 Dec 2026 06:03:00 GMT"
    When the DEN-132 RSS ingestion rate-limit backoff handler executes
    Then the backoff state is stored in the rate-limit collection with status "THROTTLED" and an expiration timestamp
    And requests to an unrelated host "https://other.ev.example/rss.xml" proceed without being paused
