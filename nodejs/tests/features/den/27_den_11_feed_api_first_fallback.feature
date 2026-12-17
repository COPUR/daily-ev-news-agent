@den @DEN-11 @LOG-REL-001
Feature: Feed and API-first fallback for repeatedly blocked scrape sources
  As a newsroom ingestion operator
  I want repeatedly blocked scrape sources to switch to approved official RSS/API feeds first or record an explicit source-disabled reason after three consecutive blocked runs
  So that blocked websites never keep failing blindly or stall daily editions

  Scenario: Repeatedly blocked scrape source falls back feed-first for accepted records while a third blocked run without fallback sets an explicit disabled reason
    Given an ingestion harness with a repeatedly blocked scrape source having an official RSS fallback and another with three blocked runs and no fallback
    When daily ingestion runs with feed and API-first fallback enabled
    Then the source with an approved feed ingests accepted records via official_rss without retrying the blocked scraper
    And the unrecoverable source records an explicit source_disabled reason after its third consecutive block
