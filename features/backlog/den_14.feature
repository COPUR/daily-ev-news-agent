@den @DEN-14 @HARN-009 @UC-DEN-BACKLOG @DEN-FS-BACKLOG @DEN-F-14 @p1 @e2e
Feature: OpenTelemetry collector and trace backend selection with end-to-end correlation
  As an operations engineer monitoring EV news ingestion, outbox dispatch, and editorial harness runs
  I want OpenTelemetry Collector and Grafana Tempo selection validated fail-closed and correlated across spans
  So that exported traces link pipeline runs, outbox events, and harness ledger IDs without leaking sensitive payloads

  @happy @regression
  Scenario: OpenTelemetry collector and Grafana Tempo selection exports correlated pipeline, outbox, and harness ledger traces
    Given the OpenTelemetry collector values manifest and an OTLP/HTTP trace receiver configured for otel-collector-tempo and grafana-tempo
    When a traced pipeline run dispatches a transactional outbox event and executes an editorial harness recommendation
    Then exported spans for pipeline, outbox dispatch, and harness recommendation share one W3C traceId with correlated domain IDs
    And broker headers carry W3C traceparent while harness ledger records and trace read models expose traceId without leaking prompts

  @negative @regression
  Scenario: Invalid collector profile, trace backend, sampler, or insecure production endpoint fails closed
    Given OpenTelemetry runtime configurations with unsupported profiles, unapproved backends, embedded credentials, out-of-range samplers, or insecure production HTTP endpoints
    When telemetry selection and runtime startup validate each invalid configuration
    Then every invalid configuration is rejected with an explicit OtelCollectorSelectionError code
    And no partial telemetry SDK registration or state mutation occurs

  @idempotency @regression
  Scenario: Re-initializing telemetry with an unchanged collector selection fingerprint is idempotent
    Given the selected OpenTelemetry runtime has already been started with a valid collector configuration
    When telemetry startup is invoked again with the exact same configuration
    Then the runtime preserves a single SDK registration with an identical selection fingerprint and no duplicate provider
