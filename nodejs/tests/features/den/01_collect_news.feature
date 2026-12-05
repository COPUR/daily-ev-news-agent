# Stage 1. Repo: COPUR/daily-ev-news-agent (nodejs/src; router mounted at /api)
#   POST /api/pipeline/run, GET /api/pipeline/runs/:runId, GET /api/sources, GET /api/taxonomy/packs
# Topics: scheduler.job.run.requested, news.raw.ingested, dedup.run.requested, dedup.run.completed
# Kaneo: DEN-56 (+DEN-11 feed fallback, DEN-13 term packs)
# Steps v1.1 (STEP-CHANGES-v1.1.md)
@mvp @den @DEN-S1 @UC-NEWS-03 @UC-NEWS-04 @UC-NEWS-02
Feature: Collect trending EV news from Turkish and global sources
  As the EV News editor
  I want news collected on schedule from compliant sources and deduplicated
  So that every edition starts from fresh, unique, attributable stories

  Background:
    Given the "DEN" acceptance stack is running
    And sources "tr-feed-1,global-feed-1" are registered with test content

  @p0 @e2e @smoke @mvp-v0.1
  Scenario: Scheduled run ingests and deduplicates stories
    # API: POST /api/pipeline/run
    When the collection pipeline runs for topic "ev" and locale "tr"
    Then an event "news.raw.ingested" is emitted
    And an event "dedup.run.completed" is emitted
    And the same story from two sources is stored once with both attributions

  @p0 @regression @mvp-v0.2
  Scenario: Pages disallowed by robots.txt are not fetched
    Given source "tr-feed-1" disallows path "/private" for crawlers
    When the collection pipeline runs for topic "ev" and locale "tr"
    Then no page under "/private" of source "tr-feed-1" is fetched

  @p1 @regression @mvp-v0.3
  Scenario: Feed fallback is used when HTML scraping fails
    # Stub: source website answers HTTP 503
    Given the website of source "global-feed-1" is unavailable
    When the collection pipeline runs for topic "ev" and locale "global"
    Then stories from source "global-feed-1" are collected from its RSS feed
