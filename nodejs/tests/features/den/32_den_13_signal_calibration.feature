@den @DEN-13 @LOG-REL-002 @UC-DEN-BACKLOG @DEN-FS-BACKLOG @DEN-F-13 @kaneo-backlog
Feature: [LOG-REL-002] Calibrate source-specific signal thresholds and term packs
  As the owner of the DEN backlog
  I want Kaneo card DEN-13 delivered as specified
  So that the queued card leaves the backlog with verified behaviour

  @happy
  Scenario: DEN-13 is implemented as described
    Given the repository COPUR/daily-ev-news-agent at main
    When the change for "[LOG-REL-002] Calibrate source-specific signal thresholds and term packs" is applied
    Then the acceptance checks for DEN-13 pass and a pull request to main is opened

  @negative
  Scenario: Invalid or incomplete input for DEN-13 fails closed
    Given an input that violates the rules of "[LOG-REL-002] Calibrate source-specific signal thresholds and term packs"
    When the change handles that input
    Then it is rejected with an explicit error and no partial state is written

  @idempotency
  Scenario: Re-running DEN-13 does not duplicate effects
    Given the change for DEN-13 was already applied
    When the same operation runs again
    Then the result is unchanged and no duplicate record, file or pull request is created
