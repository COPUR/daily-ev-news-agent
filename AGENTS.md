# Engineering Harness Guide

## Purpose

This repository is a local-first EV news platform with deterministic ingestion,
content, publishing, CPO pricing, and catalog workflows. AI features may propose
or transform content, but they do not become an authority for publishing,
configuration, secrets, data migrations, or infrastructure.

## Working Rules

- Read the closest service, its ports, adapters, tests, and architecture ADRs
  before changing a boundary.
- Preserve the existing DDD and hexagonal boundaries. Domain/application code
  must not depend directly on HTTP routes, Mongoose, model-provider SDKs, or
  Kubernetes clients unless that is its explicit adapter responsibility.
- Route model calls through `nodejs/src/services/llmGateway/`. Do not introduce
  direct provider clients in a feature service.
- Treat scraped articles, model outputs, dashboard input, and broker payloads as
  untrusted. Validate them at their boundary.
- AI code must not gain shell, browser, filesystem, Kubernetes, secret, catalog,
  publishing, or administrative mutation capabilities without an approved task
  specification, explicit server-side policy, audit trail, and human approval
  boundary.
- Keep MongoDB and its transactional outbox authoritative. Mongoose belongs only
  in infrastructure adapters; domain ports expose opaque string identities.
  Redis, Elasticsearch, Kafka, and RabbitMQ are derived delivery or projection
  paths.
- Do not add a generic agent runtime, MCP server, vector-memory store, or
  multi-agent framework without a measured product requirement and an ADR.
- Keep changes small and covered by focused tests. Do not rewrite unrelated
  files in a dirty working tree.

## Verification

Run from `nodejs/` when applicable:

```sh
npm run test:harness
npm run verify:fast
npm test
npm run build
```

`verify:fast` is the local engineering-harness check. The reusable CI workflow is
the implemented release-admission gate and additionally runs UAT, eventing, and
container checks. CodeQL and secret scanning remain independently triggered
workflows and are also reusable exact-revision release-admission gates.

## Change Checklist

1. State the affected domain boundary and failure modes.
2. Add or update approved fixtures for behavioural changes.
3. Run the narrowest relevant tests first, then `verify:fast`.
4. Treat a recurring failure as a reason to add a guide, deterministic sensor,
   fixture, or architectural fitness rule.
5. Document any new infrastructure permission, secret, model, or broker topic.
