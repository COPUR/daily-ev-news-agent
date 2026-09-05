# CI/CD

CI uses Node.js 24 and MongoDB 8. The quality job initializes a single-node `rs0`
replica set and runs the following release gates:

1. repository, dependency, immutable supply-chain, DDD/hex, architecture,
   boundary, and AI-harness checks, plus a high-severity audit of complete API
   and UI dependency trees;
2. documentation links, active-storage terminology, required PlantUML blocks,
   and expected-render existence; syntax compilation and render-freshness CI are
   still tracked work;
3. Prisma/SQLite/local-JSON decommission guard;
4. MongoDB index synchronization, reconciliation, query-plan checks, and
   distribution policy/readiness;
5. full tests plus service-level coverage gates;
6. clean TypeScript build and workflow UAT;
7. Kafka broker/topic topology smoke, production image build, and Compose
   health/dashboard smoke. The Kafka job does not yet prove a business mutation,
   outbox dispatch, duplicate delivery, or durable inbox-protected effect.

The release workflow publishes multi-architecture images with provenance/SBOM
metadata after the complete CI workflow, CodeQL, and gitleaks pass for the same
release revision and the release commit is proven to equal the current remote
tip of protected `master` or `main`. CodeQL and gitleaks remain independently
triggered workflows and also expose reusable release gates. Both sides of the
private-repository CodeQL reusable call grant `actions: read`, but code scanning
still requires a GitHub-side license and enablement. The public dashboard source
is not secret-scan allowlisted. Older tagged ancestors are rejected and the
workflow does not publish `latest`. Each architecture is built once; the final
digest is scanned per platform and the ARM64 application must actually start and
pass `/health` against a bounded MongoDB replica-set smoke. Keyless Cosign signs
the index and attaches SLSA v1 provenance, then verifies exact workflow,
repository, source ref, source SHA, subject, and platform digests before
promotion. The branch SHA and effective rules are fetched again immediately
before tag writes so a build-time branch move or rule removal fails closed. The
schema-v2 receipt records the digest-only deployment reference and evidence
hashes. The admission/promotion job is bound to the stable
`production-release` GitHub environment, which administrators must configure
with required reviewers and no administrator bypass; it gates package release
but does not deploy the application. The commit SHA identifies source and the
registry digest
identifies immutable image content; release, SHA-shaped, and quarantine tags
remain mutable registry references and cannot be environment pins. Failed
quarantine-only candidates are deleted when possible. Release packaging still
rebuilds rather than promoting the CI-built image. This workflow packages a
release but does not deploy it. A release is not production-ready merely because
the image builds: the target environment must also prove replica failover,
backup restore, secrets, broker durability, capacity, promotion, and rollback
gates. External prerequisites include no-bypass branch/tag rules, private-repo
CodeQL entitlement, restricted GHCR package writers and retention, and a
protected no-admin-bypass environment for any later deployment.

See [the repository CI guide](../../docs/CI_CD.md),
[the proposed Go/AWS CI/CD architecture](../../docs/aws-serverless/CI_CD_ARCHITECTURE.md),
[the migration report](../../docs/architecture/MONGODB_MIGRATION_REPORT.md), and
[the diagrammed delivery flow](diagrams/rendered/SequenceDeliveryOperations.svg).
