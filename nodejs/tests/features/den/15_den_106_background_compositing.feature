@den @DEN-106 @media
Feature: Thematic background compositing

  Scenario: Render with themed backgrounds
    Given assets exist for themes vote, title, approval, threshold, turkiye
    When the render stage builds the Short
    Then each theme segment uses a background from its own theme, with credits in the source line and publish reply

  Scenario: Captions stay in the safe zone
    Given assets exist for themes vote, title, approval, threshold, turkiye
    When any caption, headline or credit is drawn outside the safe zone L120 R192 T240 B470
    Then its bounding box check fails the render with a safe-zone violation

  Scenario: Output profile
    Given default Shorts output settings from the Twelve-Factor loader
    When the compositing profile is resolved for Shorts and X
    Then the default output is 1080x1920, 30 fps, at most 45 s, metadata stripped, with a derived 720x1280 X rendition
