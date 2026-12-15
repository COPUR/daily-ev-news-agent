@den @DEN-105
Feature: Licensed thematic assets

  Scenario: Store only reusable licences
    Given search results with licences CC BY-SA 4.0 and CC BY-NC 2.0
    When the scraper runs for theme "vote"
    Then only the CC BY-SA asset is stored, with licence, author, source URL and attribution metadata

  Scenario: Respect source rate limits
    Given Wikimedia returns HTTP 429
    When the scraper retries
    Then it backs off and never exceeds the configured request rate

  Scenario: Store credentials stay secret
    Then no S3 credential appears in config, logs or the repository
