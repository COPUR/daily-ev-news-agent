@den @DEN-70 @p1 @e2e
Feature: DEN-70 Engagement-scored cherry-pick, newsletter and X thread (one post per item)

  Scenario: Engagement-scored cherry-pick builds a newsletter and attributed X thread within env char limits
    Given candidate EV stories with trend velocity, subdomain weights, and source quality
    When the DEN-70 cherry-pick and X thread pipeline runs in dry-run mode with env character limits
    Then stories are ranked by the engagement formula and assembled into a newsletter and one-post-per-item X thread
    And every thread post preserves source attribution within the configured character limit with zero live outbound posts

  Scenario: DEN-62 human-approval gate blocks live X thread dispatch without explicit operator approval
    Given a prepared DEN-70 newsletter X thread with dry-run disabled
    When dispatch is attempted without explicit DEN-62 operator approval
    Then live dispatch is denied at the DEN-62 gate with zero outbound X posts and held outbox telemetry
    When dispatch is retried with explicit DEN-62 operator approval and an enabled channel
    Then the X thread dispatches root and chained reply posts idempotently through the port
