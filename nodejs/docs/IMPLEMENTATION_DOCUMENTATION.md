# Implementation Documentation

## Persistence boundary

MongoDB is the sole application authority. Schemas and workload-shaped indexes
live in [`../src/infrastructure/mongodb/models.ts`](../src/infrastructure/mongodb/models.ts).
Connection, pool, topology, and transaction policy live in
[`../src/infrastructure/mongodb/connection.ts`](../src/infrastructure/mongodb/connection.ts).
Domain-facing conversion belongs in infrastructure mappers or bounded-context
adapters; domain/application modules expose plain values and opaque identities.

## Adding a persisted capability

1. Name the owning aggregate, invariant, idempotency key, and transaction
   boundary in the application service.
2. Define or extend a domain port without importing Mongoose types.
3. Implement native document reads/writes in an infrastructure adapter. Do not
   translate table-shaped repositories into collections mechanically.
4. Store shared mutable data once and reference it; embed only bounded data owned
   by the aggregate.
5. Add an index only for a named filter/sort/uniqueness requirement and include
   its query-plan check when the path is critical.
6. Co-write an outbox record in the business transaction when an integration
   event must follow the mutation.
7. Test schema rejection, duplicate/idempotent delivery, rollback, concurrent
   claims or optimistic version conflicts, orphan detection, and outage behavior.
8. Update the collection distribution policy and operational documentation.

## Executable guardrails

```bash
npm run storage:guardrails
npm run mongo:distribution-policy
npm run mongo:indexes
npm run mongo:reconcile
npm run mongo:query-plans
npm run mongo:distribution-readiness
npm run verify:fast
```

The project rejects relational compatibility adapters, local JSON authority,
unmeasured sharding, speculative indexes, and independent database/broker writes.
See [ADR-0010](../../docs/architecture/ADR-0010-MONGODB-NATIVE-PERSISTENCE.md).
