@mvp @den @UC-DEN-10 @p0 @regression
Feature: DEN golden principles additions

  Scenario: Applicability ADR and Postgres TLS/pooling controls exist
    Given app state is in MongoDB and Keycloak uses Postgres
    When docs/adr/ and docker-compose.auth-ui.yml are checked
    Then RULE-DB-14 ADR, verify-full, and prepareThreshold=0/max_prepared_statements are present

  Scenario: CPO pricing tenant routes fail closed and compliance audit logs events
    Given a request with absent tenant_id and malformed or non-member X-Tenant-Id
    When calling CPO pricing endpoints or mutating domain records
    Then HTTP 403 is returned, context clears in finally, and compliance audit records are written
