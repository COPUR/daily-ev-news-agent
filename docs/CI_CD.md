# Continuous Integration, Release Packaging, and Deployment

Last reviewed: 2026-09-05

Node.js is the only implemented runtime in this repository's delivery workflows.
The workflow names are historical: CI and release-image publication exist, but no
workflow deploys to development, staging, or production. Therefore the current
state is not continuous deployment.

| Stage | Current state | Authority |
| --- | --- | --- |
| Pull-request/push verification | Implemented | May accept or reject a change; cannot deploy |
| Release packaging and GHCR publication | Implemented | May publish artifacts; cannot change an environment |
| Environment promotion/deployment | Not implemented | Requires a separate protected workflow and environment authority |

## CI workflow

File: `.github/workflows/ci.yml`

Triggers:
- Push to `master`/`main`
- Pull requests
- Manual (`workflow_dispatch`)
- Reusable release admission (`workflow_call`)

Stages:
1. **Quality (Node 24)**
   - Install Node dependencies (`npm ci`) with npm cache
   - `node ../scripts/check_branch_naming.mjs` (enforces branch naming convention)
   - `node ../scripts/check_repo_hygiene.mjs` (anonymity + security literal leak guard)
   - `node ../scripts/verify_principles.mjs`
   - `node ../scripts/check_migration_guardrails.mjs`
   - `node ../scripts/check_dependency_guardrails.mjs` (allowlist + inventory + MongoDB/messaging policy)
   - `npm run supply-chain:guardrails` (all external actions, runtime base
     images, production image references, and source-build revisions must be
     immutable)
   - `npm audit --audit-level=high` for the complete API build/runtime tree and
     the decoupled UI, followed by the UI security sink guard and production build
   - `node ../scripts/check_architecture_boundaries.mjs`
   - `node ../scripts/check_boundary_checklist.mjs`
   - `node ../scripts/check_ddd_hex_guardrails.mjs`
   - `npm run docs:guardrails` (Markdown links, route catalogue, active storage
     terminology, required PlantUML blocks, and expected-render existence; it does
     not currently compile PlantUML or prove render freshness)
   - `npm run observability:guardrails` (pinned Helm lint/render, deprecated chart rejection, telemetry redaction and plaintext credential checks)
   - `npm run epdk:security:guardrails`
   - `npm run storage:guardrails`
   - `npm run mongo:distribution-policy`
   - start MongoDB 8 and initialize replica set `rs0`
   - `npm run mongo:indexes`
   - `npm run mongo:reconcile`
   - `npm run mongo:query-plans`
   - `npm run mongo:distribution-readiness`
   - `npm test`
   - `npm run harness:guardrails`
   - `npm run test:harness`
   - `npm run test:tdd:services` (service-level TDD/coverage guards)
   - `npm run build`
   - UAT workflow smoke:
     - starts local LLM mock (`node scripts/mock-local-llm.mjs`)
     - starts app (`npm run start`)
     - disables existing sources for deterministic pipeline timing
     - runs `npm run test:uat`
2. **Eventing Topology Smoke**
   - Start the local Kafka-compatible broker and MongoDB replica set (`rs0`)
   - Initialize and validate declared topics/readiness
   - Run `npm run eventing:smoke:e2e` to prove transactional business mutation +
     outbox write, Kafka dispatch, idempotent consume via `event_consumer_inbox`,
     crash-after-effect recovery before offset commit, duplicate delivery
     suppression, and dead-letter replay audit (`event_replay_audit` +
     `event_consumer_audit`)
   - Upload `nodejs/.runtime/eventing-e2e-evidence.json` (with SHA-256 evidence
     digest) alongside runtime logs as CI artifacts
3. **Docker Build**
   - Build Node image from `./nodejs/Dockerfile`
4. **Compose Smoke**
   - Start root compose stack
   - Verify `GET /health`
   - Verify dashboard route `/dashboard/`
   - Tear down stack

## Security scanning workflows

Files: `.github/workflows/codeql.yml` and `.github/workflows/secret-scan.yml`

- CodeQL and gitleaks retain their independent push, pull-request, scheduled,
  and manual triggers.
- Both also expose `workflow_call`. The release workflow invokes these local
  reusable workflows, which makes the scans run from and check out the release
  event's exact source revision. The CodeQL caller and reusable job both grant
  `actions: read`, which CodeQL needs to inspect workflow-run metadata in a
  private repository; the called workflow cannot elevate a caller token.
- Release preparation has explicit `needs` dependencies on CI, CodeQL, and
  secret scanning. A failed or cancelled admission job prevents every release
  registry write.
- The gitleaks allowlist is limited to generated, cached, runtime, and local-data
  paths. Tracked dashboard and other files under `nodejs/public` are scanned.

## Release packaging workflow

File: `.github/workflows/release-images.yml`

Triggers:
- Tag push `v*`
- Manual (`workflow_dispatch`)

Behavior:
- Calls the complete CI, CodeQL, and secret-scan workflows as release-admission
  gates; image publication waits for every gate, including quality,
  eventing-topology, image-build, and Compose-smoke jobs.
- Rejects tags and manual runs unless the release commit exactly equals the
  current remote tip of protected `master` or `main`; an older ancestor cannot
  roll a current image line backward.
- Reads the active rules applying to that branch with the ephemeral
  `GITHUB_TOKEN` (metadata read) and fails closed unless GitHub reports PR
  approval with stale-review dismissal and last-push approval, strict required
  checks (or a required workflow), force-push prevention, and deletion
  prevention. The workflow cannot create or weaken those external rules.
- Pins the Buildx version plus the BuildKit and QEMU execution images; every
  external action is pinned to an immutable commit.
- Builds `linux/amd64` and `linux/arm64` exactly once per release attempt and
  pushes each platform without a tag using canonical digest references.
- Assembles those platform digests into one run-scoped
  `quarantine-do-not-deploy-*` candidate index. The candidate locator is never a
  deployment input. If admission fails, a cleanup job deletes only the exact
  GHCR version whose complete tag set is still in that quarantine namespace; it
  refuses to delete a version carrying a release locator.
- Validates the final OCI index contains exactly the intended Linux platforms,
  then scans that exact index digest for both architectures with Trivy. Any
  fixed or unfixed HIGH/CRITICAL OS or application-library finding blocks the
  release; the image secret scanner is enabled as well.
- Starts the ARM64 Node application under QEMU from the final digest against a
  bounded, digest-pinned MongoDB replica set; it requires `GET /health` to return
  an OK response within 60 seconds and verifies the running process is ARM64 and
  non-root. Both database and application startup waits are bounded.
- Generates a SLSA provenance v1 predicate, attaches it to the registry digest
  with keyless Cosign/GitHub OIDC, and signs the same digest. Before promotion,
  `cosign verify` and `cosign verify-attestation` bind the Fulcio certificate to
  the exact repository, workflow identity, event, source ref, and source SHA;
  the decoded in-toto statement is separately checked for the final index,
  source, workflow SHA/ref, and both platform digests. This portable path does
  not depend on GitHub artifact attestations, which are plan-gated for private
  repositories.
- Only after all admission checks pass, promotes the same digest to a full
  commit-SHA locator and, for a tag event, the validated release tag. Immediately
  before those writes it re-reads the protected branch SHA and effective rules,
  closing the build-time source/rules check-to-promotion gap. It preflights every
  intended locator before its first tag write and refuses any existing locator
  with different content, then verifies each created locator resolves to the
  admitted digest. The complete admission/promotion job is bound to the stable
  GitHub environment `production-release`; that is a package-release approval
  boundary and does not deploy the application.
- Retains a schema-versioned promotion receipt containing the digest-only
  deployment reference, index and platform digests, source SHA/ref, workflow
  run/attempt, observed locator digests, Cosign/Trivy versions, certificate
  identity, predicate type, and verified-statement hash. It also retains the
  signature and attestation verification output, decoded statement, and SHA-256
  evidence file for 90 days. Registry tags remain locators; the digest is the
  only deployment/rollback identity.
- Does not publish `latest`; deployment and rollback resolve the release output
  to its registry digest.
- Attaches BuildKit provenance and an SBOM to each platform build in addition to
  final-index provenance.

Image:
- `ghcr.io/<owner>/daily-ev-news-agent-node`

External prerequisites (repository code cannot grant or prove these controls):

- At the review date, GitHub returned no active rules for `master`. The release
  workflow is intentionally fail-closed until an administrator enables the
  review, strict-check/required-workflow, force-push, and deletion rules checked
  by the workflow.
- Those branch and `v*` tag rules must apply to administrators and automation
  identities without a release-path bypass. GitHub's effective branch-rules
  response used by this workflow does not expose enough actor detail to prove
  that no administrator or ruleset bypass exists.
- Code scanning must be enabled and licensed for this private repository.
  `actions: read` fixes token scope but cannot supply a missing GitHub Code
  Security entitlement or enable the feature.
- GHCR package write/delete access must be limited to this repository's release
  workflow and a break-glass administrator under audit. The workflow's serialized
  inspect-create-inspect sequence detects conflicting locator content during its
  run, but a workflow cannot make GHCR tags immutable against another writer.
- Administrators must configure the referenced `production-release` environment
  with required human reviewers and no administrator bypass. The workflow
  binding alone does not create those GitHub-side protection rules. Any future
  application-deployment environment needs its own protected boundary. Package
  retention must remove abandoned quarantine-only versions if cancellation
  prevents the in-workflow cleanup job.

Publishing the image does not prove production readiness or perform deployment.
The target environment must independently prove security, migration,
replica/broker durability, capacity, backup/restore, observability, and rollback
gates.

The CI image build is a pre-release Dockerfile smoke, not a promoted artifact.
The release workflow builds each target once, and every scan, smoke,
signature/attestation, locator, receipt, and later deployment reference is bound
to the assembled digest; it does not rebuild after artifact admission.

## Required deployment workflow

Before this repository can claim CD, add and exercise a separate promotion
workflow with all of the following:

1. Separate development, staging, and production environments with least-
   privilege workload identities; no long-lived cloud credential in GitHub.
2. Build once and promote the same digest. Production manifests pin the image
   digest, not `latest`, branch, or another mutable tag.
3. Protected production environment, explicit human approval, deployment
   concurrency control, and a complete audit receipt.
4. Pre-deployment compatibility/migration checks and post-deployment health,
   readiness, contract, eventing, and reconciliation smoke tests.
5. Progressive/canary rollout where the platform supports it, alarms with an
   owner, and an automatic or one-command rollback to a known digest.
6. Expand/migrate/contract data changes that keep old and new application
   versions compatible throughout rollback.
7. Signed evidence for change, commit, artifact digest/SBOM/provenance, approver,
   target, tests, rollout observation, and rollback outcome.

The proposed separate Go/AWS delivery design is documented in the
[Go native AWS serverless repository plan](GO_AWS_SERVERLESS_REPOSITORY_PLAN.md)
and the detailed
[Go/AWS CI/CD architecture](aws-serverless/CI_CD_ARCHITECTURE.md).
It is not an implemented workflow in this repository.

## Local equivalents
- `node scripts/check_branch_naming.mjs <branch-name>`
- `node scripts/check_repo_hygiene.mjs`
- `make verify-principles`
- `make verify-migration` (strict; CI/release parity)
- `make verify-migration-local` (developer mode; allows populated local `.env`)
- `make verify-dependencies`
- `make verify-architecture`
- `make verify-boundary-checklist`
- `make verify-ddd-hex`
- `make test`
- `make build`
- `make ci-local`
- `make compose-smoke`
- `cd nodejs && npm run arch:guardrails`
- `cd nodejs && npm run deps:guardrails`
- `cd nodejs && npm run boundary:checklist`
- `cd nodejs && npm run ddd:guardrails`
- `cd nodejs && npm run test:node-only`
- `cd nodejs && npm run test:tdd:services`
- `cd nodejs && npm run storage:guardrails`
- `cd nodejs && npm run docs:guardrails`
- `cd nodejs && npm run observability:guardrails`
- `plantuml -checkonly nodejs/docs/diagrams/*.puml`
- `plantuml -tsvg -o rendered nodejs/docs/diagrams/*.puml`
- `cd nodejs && npm run mongo:distribution-policy`
- `cd nodejs && npm run mongo:indexes`
- `cd nodejs && npm run mongo:reconcile`
- `cd nodejs && npm run mongo:query-plans`
- `cd nodejs && npm run mongo:distribution-readiness`
- `cd nodejs && npm run eventing:smoke:e2e`
- `cd nodejs && npm run test:uat`

## Branch naming standard
Allowed exact branches:
- `main`
- `master`
- `develop`

Allowed prefixes:
- `feat/<slug>`
- `feature/<slug>`
- `bugfix/<slug>`
- `hotfix/<slug>`
- `release/<slug>`
- `chore/<slug>`
- `docs/<slug>`
- `refactor/<slug>`
- `test/<slug>`
- `codex/<slug>`
- `dependabot/<slug>`
- `deploy/<slug>`

Slug format:
- lowercase segments, numbers allowed, separators: `.`, `_`, `-`, `/`
- example: `feature/dedup-ai-deterministic-judge`
