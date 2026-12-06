# Stage 2. Repo: COPUR/daily-ev-news-agent
#   POST /api/newsletter/documents/:documentId/refine, GET /api/newsletter/documents/latest,
#   POST /api/newsletter/documents/:documentId/news/:articleId/prepare-x-post,
#   POST /api/newsletter/documents/:documentId/news/:articleId/approval, GET /api/x/preview
# Engagement-scored cherry-pick: services/ranking.ts (partial; NEWS-25). X thread per newsletter: NEWS-26 partial
# Kaneo: DEN-57, DEN-70, DEN-62
# Steps v1.1 (STEP-CHANGES-v1.1.md)
@mvp @den @DEN-S2 @UC-NEWS-08 @UC-NEWS-25 @UC-NEWS-26 @UC-NEWS-17
Feature: Cherry-pick, newsletter and X thread (dry-run)
  As the EV News editor
  I want the best stories picked by score, a newsletter assembled and one X post per item prepared
  So that each edition is published consistently once I approve it

  Background:
    Given the "DEN" acceptance stack is running
    And 20 deduplicated stories with engagement scores are stored for today
    And channel "x" is in mode "dry-run"

  @p0 @e2e @smoke @mvp-v0.1
  Scenario: Top stories become a newsletter and an X thread preview
    Given today's newsletter has been assembled from the top 8 stories by score
    When X posts are prepared for every newsletter item
    Then the newsletter contains 8 items with source attribution
    And an X thread preview with 8 posts is available
    And nothing is posted to channel "x"

  @p0 @regression @mvp-v0.2
  Scenario: Nothing is posted without human approval
    Given X posts have been prepared for every newsletter item
    When the publishing agent posts item 1 without approval
    Then the request is forbidden
    And nothing is posted to channel "x"

  @p1 @regression @mvp-v0.3
  Scenario Outline: Post text respects X limits and hashtag rules
    When an X post is prepared for an item with a <length>-character summary
    Then the prepared post has at most 280 characters and at most <tags> hashtags

    Examples:
      | length | tags |
      | 120    | 2    |
      | 600    | 2    |
