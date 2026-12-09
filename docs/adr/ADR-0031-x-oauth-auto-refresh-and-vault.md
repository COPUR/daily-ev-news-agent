---
status: accepted
approved-by: Ali Çopur (2026-12-09), in place of the four-architect BDAT Phase-0 review
date: 2026-12-07
deciders: owner, technology + data architects, DEN chief
---
# ADR-0031: X OAuth2 auto-refresh with vault-only token storage and masking

## Context and Problem Statement
The X publisher (DEN-100) must never fail on an expired access token, and rotated tokens must never land in files that can be committed.

## Decision Outcome
Before every X call, `ensure_fresh()` refreshes when expiry is unknown, past, or less than 5 minutes away (`refresh_token` grant, Basic client auth). It takes a single-flight file lock and re-reads state after acquiring it. The rotated access token, refresh token and expiry are written only to the DEN vault: stand-in backend macOS Keychain, service `den.vault.x-oauth2`, keys `client_id`, `client_secret`, `access_token`, `refresh_token`, `access_token_expires_at`. Production backend: OpenBao (DEN-97). Writes are read-back verified, and the refresh token is written last. On HTTP 401 the client forces one refresh and retries once. All logs, errors, tracebacks and HTTP debug output pass through `scrub()`: known values and token-shaped strings are masked as the first 4 characters plus `****`. The unit test `tests/test_token_masking.py` asserts that no raw token appears. A gitleaks or secret scan runs before every push.
