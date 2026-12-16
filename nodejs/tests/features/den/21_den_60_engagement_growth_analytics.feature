@DEN @DEN-J5 @DEN-60 @analytics
Feature: Per-platform engagement ingestion and growth KPI analytics
  As an EV News producer
  I want official per-platform engagement metrics ingested behind Redis-style rate limits and aggregated into cohort and growth KPIs
  So that channel performance is tracked reliably with CloudEvents outbox notifications

  Scenario: Enforce per-platform rate limit before calling external fetchers
    Given the X engagement rate-limit bucket has capacity 1 per window
    When engagement ingestion runs twice for X within the same window
    Then the second run fails with rate limit exceeded without invoking the fetcher

  Scenario: Idempotent 4-platform dry-run metrics ingestion and KPI dashboard summary
    Given dry-run metrics fetchers for x, youtube, tiktok, and instagram
    When engagement ingestion runs twice with the same idempotencyKey
    Then metrics are persisted and aggregated into platform growth and weekly cohorts once
    And one CloudEvents outbox event is recorded for engagement.metrics.ingested.v1
