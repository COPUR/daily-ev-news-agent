@mvp3 @den @DEN-100 @p0 @security
Feature: X publisher via social credentials vault
  Background:
    Given the X publisher is configured from Twelve-Factor env defaults with dry-run default

  Scenario: Dry-run default validates chunked video, no-URL main post, single-URL source reply, and 24h poll without calling X
    Given a connected X account inside the social credentials vault
    And a 9 MiB MP4 video buffer, a URL-free Turkish main caption, a single-URL source reply, and a 24h poll
    When the publisher runs in its default mode
    Then zero HTTP requests are dispatched to X
    And the dry-run receipt records 3 planned 4 MiB upload chunks, no URL in the main post, exactly one approved source URL in the reply, and a 24-hour URL-free poll
    And vault access or refresh tokens never appear in receipts or logs

  Scenario: Live authorized publish executes X v2 upload, 401 single-flight vault refresh retry, reply, poll, and own-post metrics
    Given a connected X account inside the social credentials vault whose current token triggers one 401 expiry
    And the owner explicitly authorized live publishing with the mock X v2 transport
    When the publisher executes the video package and reads own-post public_metrics
    Then the vault performs a single-flight lock refresh with atomic token-version swap and retries once cleanly
    And X receives initialize, chunked append, finalize, status, URL-free main post with media, single-URL reply, 24h poll without media or URL, and own-post public_metrics read

  Scenario: Budget circuit breaker halts dispatch before exceeding test cap or cumulative total cap
    Given a budget circuit breaker with test cap 0.50 USD and cumulative total cap 2.80 USD
    When a publish batch attempts to exceed the test cap and another attempts to exceed the total cap
    Then both attempts fail closed with XBudgetCircuitBreakerError before any X API request is sent

  Scenario: Content guardrails reject URL in main post, multi-URL reply, poll URL or media, and anonymity leaks
    Given a connected X account inside the social credentials vault
    When packages violate url_in_main_post, exact-one reply URL, URL-free 24h poll, or Turkish anonymity rules
    Then the X publisher rejects every violating package before budget charging or network dispatch
