@den @DEN-80 @p1 @e2e
Feature: DEN-80 Seven-stage dry-run E2E family journey with zero outbound posts

  Scenario: Execute all 7 DEN pipeline stages in dry-run with fakes holding outbound publishing at DEN-62 gate
    Given fake adapters for all seven DEN stages with dry-run publish gates enabled
    When the 7-stage dry-run E2E journey runs end-to-end without and then with explicit DEN-62 operator approval
    Then all seven stages complete with zero real outbound posts across X, YouTube, Instagram, and TikTok
