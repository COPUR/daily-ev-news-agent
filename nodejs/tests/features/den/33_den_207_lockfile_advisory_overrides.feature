@den @DEN-207 @p1 @e2e @regression
Feature: Transitive dependency lockfile advisory overrides and supply-chain parity
  As a security engineer maintaining the DEN Node.js runtime
  I want transitive ws, glob, and minimatch packages pinned to patched releases in package.json and package-lock.json
  So that npm audit and shift-left OSV lockfile scans remain free of known advisories without violating dependency guardrails

  @happy
  Scenario: Patched overrides resolve ws, glob, and minimatch to advisory-free versions across the lockfile
    Given the DEN Node.js package manifest and lockfile under "nodejs/"
    When every resolved "ws", "glob", and "minimatch" lockfile entry is inspected against minimum patched versions
    Then every "ws" entry is at least "8.23.4", every "glob" entry is at least "15.0.14", and every "minimatch" entry is at least "11.0.33"
    And the declared overrides in "nodejs/package.json" enforce those minimum patched versions

  @negative
  Scenario: Lockfile policy evaluator rejects vulnerable transitive ws and glob versions fail-closed
    Given synthetic lockfile snapshots containing vulnerable "ws@8.23.1" and "glob@14.0.9" resolutions
    When the lockfile minimum-version policy evaluates each synthetic snapshot
    Then every vulnerable snapshot is rejected with explicit package and version violation details

  @regression
  Scenario: Dependency allowlist and supply-chain guardrails pass alongside the patched overrides
    Given the patched dependency overrides in "nodejs/package.json" and "nodejs/package-lock.json"
    When the repository dependency and supply-chain guardrails execute
    Then both guardrails pass with zero violations and no undeclared runtime dependencies
