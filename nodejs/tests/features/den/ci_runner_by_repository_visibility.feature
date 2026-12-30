@DEN-164 @UC-NEWS-02 @DEN-FS-02 @DEN-F02 @p0 @ci-visibility @security
Feature: Select free CI runner by repository visibility in daily-ev-news-agent
  As the owner operating the DEN delivery stream
  I want CI workflows and reusable-workflow callers to select the runner from repository visibility
  So that public repositories run on free GitHub-hosted ubuntu-latest without exposing self-hosted runners to outside code, and private repositories restore free self-hosted runners

  @p0 @public @happy
  Scenario: Public repository routes direct workflow jobs and reusable-workflow callers to free ubuntu-latest
    Given the repository "COPUR/daily-ev-news-agent" has visibility "public"
    And the direct workflows ".github/workflows/ci.yml" (6 jobs), "codeql.yml" (2), "release-images.yml" (4), "secret-scan.yml" (1), and "shift-left-cve.yml" (2) use visibility-based runs-on expressions
    And the reusable-workflow callers "architect-approval.yml", "journey-gate.yml", "test-first-evidence.yml", and "twelve-factor-lint.yml" pass visibility-based string runner inputs
    When GitHub Actions evaluates runner selection for a public repository event
    Then every direct workflow job resolves runs-on to "ubuntu-latest"
    And every reusable-workflow caller passes the string runner input "ubuntu-latest"
    And no job targets a self-hosted or paid runner

  @p0 @private @happy
  Scenario: Private repository restores free self-hosted runners without changing variables or registrations
    Given the repository "COPUR/daily-ev-news-agent" has visibility "private"
    When GitHub Actions evaluates runner selection for a private repository event
    Then every direct workflow job in the five listed workflows resolves runs-on to ["self-hosted", "linux", "copur-free"]
    And every reusable-workflow caller passes the string runner input "copur-free"
    And repository variables and self-hosted runner registrations remain unchanged

  @p0 @triggers @security
  Scenario: Scheduled and reusable-workflow triggers respect visibility and never select a paid runner
    Given ".github/workflows/codeql.yml" and ".github/workflows/secret-scan.yml" are triggered on "schedule" and reusable workflows are invoked via "workflow_call"
    When runner selection is evaluated for both "public" and "private" repository visibility
    Then public events resolve exclusively to standard free "ubuntu-latest"
    And private events resolve exclusively to free self-hosted "copur-free"
    And pinned reusable-workflow template SHAs remain unchanged with zero edits to the shared template repository

  @p0 @gates @negative
  Scenario: Existing quality gates are preserved and no hard-coded self-hosted runner remains
    Given the nine listed workflow files under ".github/workflows/" are audited
    When the CI workflow guardrail test suite runs
    Then zero hard-coded self-hosted or copur-free runs-on or runner literals remain in the listed workflows
    And every existing gate, test, journey test, required check name, coverage threshold, and security scan remains intact with zero tests deleted, skipped, or weakened
