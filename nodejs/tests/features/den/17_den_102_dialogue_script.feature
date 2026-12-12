@DEN-102
Feature: Two-speaker dialogue script
  Scenario: Generate a dialogue for a verified story
    Given dialogue.enabled is true with roles anchor=female_clone and questioner=male_clone
    When the script stage runs on a story with at least 2 sources
    Then turns alternate questioner -> anchor, questions are at most 8 words
    And the anchor turns cover Ne, Kim, Nerede, Ne zaman, Neden, Nasıl
    And no anonymity term appears in any turn

  Scenario: Fit to duration without speeding up speech
    Given synthesized audio is 52 s and the hard cap is 45 s
    When the assembler fits the timeline
    Then optional Q/A pairs are dropped first and atempo never exceeds 1.03
