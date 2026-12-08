# Journey: DEN-J7-APPROVE (MVP-2, v0.2: no post without approval 3 pts, owner role to go live 2 pts)
# Regression guardrails (@mvp): 01_collect_news.feature (robots.txt, 2 pts) + DEN MVP-1 Bearer 8/8 operator journey
# Target repos: COPUR/daily-ev-news-agent (approval, newsletter/X UI/API, and /api/channels/:platform/switch)
# Kaneo: DEN-93 ([MVP2-DEN]), DEN-57, DEN-62, DEN-70
@mvp2 @den @DEN-J7-APPROVE @p0 @e2e @mvp-v0.2 @UC-NEWS-14 @UC-NEWS-16 @UC-NEWS-17 @UC-NEWS-22 @UC-NEWS-26
Feature: Human approval gate and owner-only channel live switch (dry-run)
  As the EV News operator and account owner
  I want prepared newsletters and X threads reviewed before any post and live channel switches restricted to the owner
  So that nothing is published unapproved or pushed to a live channel by a non-owner

  Background:
    Given the "DEN" acceptance stack is running
    And operator identity "den-test-operator" (role "operator") and owner identity (role "owner") are configured from environment
    And a prepared newsletter and X thread are available for today's edition
    And channels "x" and "youtube" are in mode "dry-run"

  @p0 @e2e
  Scenario: Operator reviews prepared newsletter and X thread; unapproved post is refused
    Given "den-test-operator" is signed into the operator UI with Bearer authentication
    When "den-test-operator" opens the prepared newsletter and X thread in the UI
    Then the prepared newsletter and X thread preview are displayed
    When the publishing agent attempts to post item 1 without human approval
    Then the request is refused with status 403 or 409
    And 0 real posts are made on channel "x"

  @p0 @e2e
  Scenario Outline: Non-owner operator cannot switch a channel to live
    Given "den-test-operator" is signed in with role "operator"
    When "den-test-operator" attempts to switch channel "<platform>" to "live"
    Then the request is refused with status 403
    And channel "<platform>" remains in mode "dry-run"

    Examples:
      | platform |
      | x        |
      | youtube  |

  @p0 @e2e
  Scenario: Owner approves an X draft and triggers publish in dry-run
    Given the owner identity is signed into the operator UI with Bearer authentication
    When the owner approves X draft item 1 and triggers publish
    Then the publish succeeds in "dry-run" with a "dry_run" receipt
    And an approval and publish audit record is written
    And 0 external live posts are sent on channel "x"
