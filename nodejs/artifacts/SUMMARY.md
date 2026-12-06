# DEN MVP TDD Red/Green Evidence Summary (`DEN-87` / `DEN-53`)

Raw log files (~23,950 lines) were archived out of git onto Kaneo `DEN-87` (`fai3tzufan4qoyosqm8guxsx`),
computed from commit `ebef079008c253e9b0e0c7013e3b236581cfd1b2`.

| Artifact | Lines | SHA-256 | Outcome Summary |
|---|---:|---|---|
| `red-tdd-fixes.txt` | 12,495 | `f5376533d0ccecec7b493f34fcd8dda7169fb0cac040ed32f202c2819ba64270` | RED: 5 failed (5) files, 12 failed | 2 passed (14) tests (BOLA, 12F auth, X dry-run, Turkish citations, trace) |
| `red-den87-mvp-bugfixes.txt` | 10,834 | `bb6488ce381a0d8c8a0c5c24b219bab2589bfbbd0bb9cdf509729b9ba082b6b0` | RED: 2 failed (2) files, 13 failed (13) tests (DEN-88..90 WebAuthn/counter/enrollment) |
| `red-den91-den92.txt` | 57 | `baa556a9f3663820250a7e593b646f9e030a7f526a44aa7c6e828155b09feedf` | RED: 1 failed (1) file, 2 failed | 10 skipped (12) tests (DEN-91/92 pause source & duration formatting) |
| `red-den-mvp-journey-ui.txt` | 20 | `d4b36d0f7243fe820acf125d2d49970d6d25ce1c811aaa1e4360acf0598e3abe` | RED: test:journey:ui (@DEN-J1) 1 failed (ECONNREFUSED), JOURNEY_EXIT=1 |
| `green-tdd-fixes.txt` | 157 | `cfcba68814d5bfa44d9faf489a19f78de50bf5874966c0b1454d505f7841fdcd` | GREEN: security, 12F auth, X dry-run, citation, trace TDD suites passing |
| `green-den87-mvp-bugfixes.txt` | 15 | `ddb458029f80675960df576407693ffce8b11d8fe2062cd0bafe828e4122ff28` | GREEN: den87MvpBugfixes + security unit suites passing |
| `green-den-mvp-journey.txt` | 10 | `9268d1665799cc85429f182fa5aac20d2be642d9232956b0a998efc08854acd5` | GREEN: test:journey:ui (@DEN-J1) 1 scenario (1 passed), 8 steps (8 passed), 2m 54.942s |
| `green-api-live.txt` | 14 | `3fece79d634bd9a1fa6dda1a37df729c8ff92fc728bc73b7896741eb75c4ef02` | GREEN: test:e2e:api 8/8 live API checks passing |
| `green-playwright.txt` | 24 | `38bdc9ad541842c31e5c2e3cff5b43967d5a9c3d66a426b9d7f6a4fdd23e44e7` | GREEN: test:e2e:playwright 6-tab + CDP WebAuthn + Axe (0 crit/serious) + 0px overflow |
| `green-smoke-den-mvp.txt` | 23 | `65b38383cf4bd43e36b52537b5f2742116aa24dcb0888c9e4479f2f35cd836b0` | GREEN: smoke_den_mvp.py passing against local deliverable stack |
| `green-bdd-smoke.txt` | 10 | `738bdcdbeb87e334514edd40bf09eb3c91eeaa1556694b46c6d6d02b2e214d3e` | GREEN: test:bdd:smoke passing |
| `green-bdd-score.txt` | 32 | `411c98a25914c45f37379788f45452ef31f5d8783f98602fa9800094d913293e` | GREEN: test:bdd:score DEN mvp 8/8 (100.0%), v0.1 P0 100.0% |
| `green-full-unit-coverage.txt` | 245 | `7fda5ac47e8f49920e9375aec33c7e4ab21d0dc174dcc0d5a97abea1cde2b0d3` | GREEN: full-module Vitest v8 report (194 passed | 1 skipped files, 1,173 passed | 1 skipped tests) |
| `green-full-vitest-summary.txt` | 14 | `b5b135b78e37304ee17d5dd27d213c9d190fef1bbc6be43212eb20f73af0a398` | GREEN: Lines 91.0% (12,593/13,837), Statements 88.23% (13,663/15,484), Functions 90.04% |
