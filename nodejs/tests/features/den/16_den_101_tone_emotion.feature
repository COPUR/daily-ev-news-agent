@den @DEN-101 @media
Feature: Tone and emotion settings

  Scenario: Editor selects emotions
    Given I am on the dashboard Config screen with passkey-authenticated access
    When I tick "heyecan" and "müjde" and set intensity to 0.7 and save
    Then editorial.config.tone.emotions_selected equals ["heyecan","müjde"] after schema validation
    And the next dialogue script job prompt contains the selected emotions and intensity

  Scenario: Facts are never changed by tone
    Given a story whose sources state "15 Aralık" and "%65"
    When a script is generated with emotions "heyecan, aciliyet"
    Then every number and date in the script matches the sources, else the fact gate fails the job
