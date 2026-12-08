# MVP Operator UI Journey (DEN-84 / DEN-87 / DEN-80).
# Drives the real dashboard UI via Playwright + WebAuthn virtual authenticator.
@mvp @den @DEN-J1 @p0 @e2e @smoke @mvp-v0.1
Feature: Operator MVP UI journey (passkey sign-in, dry-run collection, newsletter draft)
  As the EV News operator
  I want to sign in with a passkey, trigger collection in dry-run mode, and inspect the newsletter draft
  So that I can verify and edit each daily edition without live social posting

  Scenario: Operator signs in with passkey, runs collect dry-run, sees dashboard results, and opens newsletter draft
    Given the "DEN" dashboard is open on the canonical localhost origin
    When the operator signs in to the dashboard using a WebAuthn passkey
    And runs the news collection pipeline in dry-run mode from the Operations tab
    Then the dashboard shows the completed pipeline run summary with human-readable duration and explicit zero counts
    And a newsletter draft with attributed stories is open in the Review workspace with DRY RUN badge and zero live posts
