@mvp3 @den @DEN-97 @p0 @e2e @security
Feature: Social credentials vault
  Background:
    Given DEN has phase-0 BDAT approval and publisher defaults to dry-run

  Scenario: Connect X via the UI with passkey
    Given an enrolled operator on the Vault screen
    When they choose Connect X, complete passkey step-up, and finish the OAuth 2.0 PKCE flow
    Then the connection shows provider, scopes, expiry and last-used
    And access and refresh tokens are never returned by the API or rendered in the UI

  Scenario: Token refresh rotation
    Given a stored X refresh token
    When concurrent workers need a fresh access token
    Then a single-flight lock is taken, the access+refresh pair is swapped atomically, the previous token-version is invalidated, and an audit record is written

  Scenario: Revoke
    Given a connected X account
    When the operator confirms Revoke after passkey step-up
    Then the remote grant is revoked when supported, local ciphertext and token-versions are shredded or marked revoked, and the connection shows disconnected
