@den @DEN-14 @HARN-009 @UC-DEN-BACKLOG @DEN-FS-BACKLOG @DEN-F-14 @kaneo-backlog
Feature: [HARN-009] Select OpenTelemetry collector/backend
  As the owner of the DEN backlog
  I want Kaneo card DEN-14 delivered as specified
  So that the queued card leaves the backlog with verified behaviour

  @happy
  Scenario: DEN-14 is implemented as described
    Given the repository COPUR/daily-ev-news-agent at main
    When the change for "[HARN-009] Select OpenTelemetry collector/backend" is applied
    Then the acceptance checks for DEN-14 pass and a pull request to main is opened

  @negative
  Scenario: Invalid or incomplete input for DEN-14 fails closed
    Given an input that violates the rules of "[HARN-009] Select OpenTelemetry collector/backend"
    When the change handles that input
    Then it is rejected with an explicit error and no partial state is written

  @idempotency
  Scenario: Re-running DEN-14 does not duplicate effects
    Given the change for DEN-14 was already applied
    When the same operation runs again
    Then the result is unchanged and no duplicate record, file or pull request is created
