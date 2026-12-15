@DEN @DEN-J6 @DEN-61 @optimisation
Feature: Self-optimisation loop with A/B experiments and reversible trend/prompt feedback
  As an EV News growth operator
  I want A/B experiments across topics, titles, thumbnails, and posting times to emit CloudEvents and feed reversible versioned trend/prompt updates
  So that engagement improves continuously while every prompt and weight change remains auditable and reversible

  Scenario: Create and assign an A/B experiment then conclude with reversible tuning feedback
    Given an active self-optimisation service with baseline version 1 trend weights and prompts
    When an A/B title experiment is created, assigned idempotently, concluded with a winner, and rolled back
    Then CloudEvents experiment.assigned.v1 and experiment.concluded.v1 are emitted and versioned weights/prompts roll back cleanly
