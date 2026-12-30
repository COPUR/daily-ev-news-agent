---
status: accepted
date: 2026-12-27
deciders: owner, DEN chief
---
# ADR-RULE-DB-14: Tenancy Applicability (MongoDB App Store, Keycloak-Only PostgreSQL)

## Context and Problem Statement
`RULE-DB-14` (source alias `RULE-MT-08`) requires PostgreSQL Row-Level Security (`ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY`) with separate DDL migration owner and DML runtime roles (`NOSUPERUSER`, `NOBYPASSRLS`), parameterized `SELECT set_config('app.current_tenant', $1, true)` inside transactions, fail-closed `NULLIF(current_setting('app.current_tenant', true), '')::uuid` predicates, and composite `(tenant_id, id)` primary and foreign keys.

In `COPUR/daily-ev-news-agent`, all application domain data is stored exclusively in MongoDB (`models.ts`). PostgreSQL is used solely as the backing database for Keycloak IAM in `docker-compose.auth-ui.yml`.

## Decision Outcome
1. **MongoDB remains the sole application datastore**; no relational application tenant tables are invented.
2. **PostgreSQL remains strictly scoped to Keycloak IAM** with `sslmode=verify-full` and `prepareThreshold=0` (`RULE-DB-07` addendum).
3. **Binding Relational Trigger:** If any application domain table is ever introduced in PostgreSQL in the future, it **MUST** comply with `RULE-DB-14` in full: `ENABLE ROW LEVEL SECURITY`, `FORCE ROW LEVEL SECURITY`, `NOSUPERUSER`/`NOBYPASSRLS` runtime role, parameterized `SELECT set_config('app.current_tenant', $1, true)`, fail-closed `NULLIF(current_setting('app.current_tenant', true), '')::uuid`, and composite `(tenant_id, id)` primary and foreign keys.
