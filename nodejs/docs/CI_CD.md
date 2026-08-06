# CI/CD

CI uses Node.js 24 and MongoDB 8. The quality job initializes a single-node `rs0`
replica set and runs the following release gates:

1. repository, dependency, DDD/hex, architecture, boundary, and AI-harness checks;
2. documentation links, active-storage terminology, PlantUML syntax, and
   source/render parity;
3. Prisma/SQLite/local-JSON decommission guard;
4. MongoDB index synchronization, reconciliation, query-plan checks, and
   distribution policy/readiness;
5. full tests plus service-level coverage gates;
6. clean TypeScript build and workflow UAT;
7. production image build and Compose health/dashboard smoke.

The release workflow publishes immutable multi-architecture images with
provenance/SBOM metadata. A release is not production-ready merely because the
image builds: the target environment must also prove replica failover, backup
restore, secrets, broker durability, and capacity gates.

See [the repository CI guide](../../docs/CI_CD.md),
[the migration report](../../docs/architecture/MONGODB_MIGRATION_REPORT.md), and
[the diagrammed delivery flow](diagrams/rendered/SequenceDeliveryOperations.svg).
