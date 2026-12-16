@den @DEN-33 @DDD-EDA-020
Feature: Coupling fitness checks block cycles, direct model leaks, and cross-context repository imports in CI
  As an application architect
  I want configured import cycles, cross-context repository imports, and new direct Mongoose/MongoDB model imports to fail CI deterministically
  So that bounded contexts stay decoupled and legacy direct model access cannot expand

  Scenario: Architecture fitness checker allows valid bounded-context barrels and rejects cycles, cross-context repositories, and direct model leaks
    Given the repository architecture boundary configuration is loaded
    When the coupling fitness evaluator scans clean bounded-context imports alongside synthetic cycle, model leak, and cross-context repository violations
    Then clean bounded-context imports pass without error
    And synthetic cycle, direct model import, and cross-context repository violations are reported cleanly
