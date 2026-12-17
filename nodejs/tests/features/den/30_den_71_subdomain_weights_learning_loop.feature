@den @DEN-71 @p1 @e2e
Feature: DEN-71 Per-subdomain engagement weights and learning loop

  Scenario: Learning loop previews bounded weight updates in dry-run, applies a new version, rolls back, and feeds DEN-S2 scoring
    Given classified EV ecosystem stories and DEN-68 engagement summaries per subdomain and platform
    When the DEN-71 learning loop runs in dry-run mode
    Then proposed per-subdomain weight updates obey step-size, decay, floor/cap, and minimum-sample rules without mutating active weights
    When the learning loop applies the update and feeds DEN-S2 scoring
    Then active weights update to a versioned snapshot consumed by DEN-S2 and support rollback to the previous version
