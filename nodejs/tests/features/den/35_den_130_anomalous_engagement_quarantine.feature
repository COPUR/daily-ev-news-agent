@den @DEN-130 @UC-DEN-01 @p1 @regression
Feature: DEN-130 Pre-execution anomalous engagement spike quarantine

  Scenario: Engagement spike exceeding 5x standard deviation is quarantined before weight calculation
    Given active subdomain weight snapshots exist for platform "x"
    And incoming engagement samples include a spike exceeding 5x standard deviation
    When the DEN-130 learning loop executes pre-execution anomaly detection
    Then the anomalous engagement sample is filtered out before subdomain weight calculations
    And the quarantined sample is stored in the audit collection with reason "ANOMALOUS_ENGAGEMENT_SPIKE_EXCEEDED"
    And event "news.subdomain.metrics_quarantined.v1" is emitted
    And the current active subdomain weight snapshot is retained without anomalous corruption
