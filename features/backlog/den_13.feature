@den @DEN-13 @LOG-REL-002 @UC-DEN-BACKLOG @DEN-FS-BACKLOG @DEN-F-13 @p1 @e2e
Feature: Source-specific signal threshold and term-pack calibration
  As an editorial operator curating daily EV and physical-AI coverage
  I want source-specific signal thresholds and term packs calibrated and validated fail-closed
  So that false-negative drops decline without sacrificing topic classification precision

  @happy @regression
  Scenario: Calibrated thresholds and term packs reduce false negatives while preserving topic precision
    Given the versioned EV and physical-AI signal calibration fixture corpus and built-in source catalog
    When the fixture corpus is evaluated against pre-calibration baselines and calibrated source configs
    Then the calibrated false-negative rate is strictly lower than baseline with zero false negatives or false positives
    And accepted fixtures maintain full topic classification precision across EV, Battery, BMS, SDV, AV, and Vehicle Software
    And the taxonomy exposes calibrated EV battery, megawatt charging, and SDV zonal OTA term packs

  @negative @regression
  Scenario: Invalid source signal configurations fail closed without mutating source state
    Given source signal payloads containing unknown term packs, out-of-range thresholds, conflicting keywords, or non-object configs
    When source signal calibration and source mutation routes validate those payloads
    Then every invalid payload fails closed with an explicit calibration error code and HTTP 400
    And no partial source configuration is persisted to the registry

  @idempotency @regression
  Scenario: Re-applying signal calibration and evaluation is deterministic and idempotent
    Given the built-in source catalog has already been validated and evaluated against the fixture corpus
    When source signal calibration and fixture evaluation execute a second time
    Then canonical source configurations and evaluation metrics are identical with no duplicate entries or catalog mutation
