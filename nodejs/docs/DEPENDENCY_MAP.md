# Dependency Map

The runtime dependency graph is intentionally one-way:

```mermaid
flowchart LR
  routes["routes"] --> applications["application services"]
  applications --> domain["domain types / invariants / ports"]
  composition["composition roots"] --> applications
  composition --> adapters["infrastructure adapters"]
  adapters --> domain
  adapters --> mongoose["Mongoose 9 / MongoDB driver"]
  applications --> gateway["LLM gateway port"]
  gateway --> providers["provider SDK / HTTP strategies"]
```

| Dependency family | Allowed responsibility | Forbidden role |
| --- | --- | --- |
| Mongoose / MongoDB driver | Schemas, indexes, native queries, transactions, and connection policy in infrastructure | Domain/application imports or SQL emulation |
| Express / Zod | HTTP routing and boundary validation | Domain rules |
| KafkaJS / amqplib | Delivery of committed canonical events | Business authority or atomicity claims |
| Redis | Bounded cache-aside catalog views | Idempotency or business-state authority |
| Elasticsearch | Rebuildable search projection | Source of truth |
| OpenAI/provider clients | Strategies behind `services/llmGateway/` | Direct feature-service imports or tool authority |
| Playwright / JSDOM / Readability | Controlled retrieval and test/browser parsing | Administrative automation |

Keycloak's own database is external identity infrastructure and outside
application persistence ownership. The executable allowlist and module mapping
live in [`../config/dependency-guardrails.json`](../config/dependency-guardrails.json)
and [`../config/dependency-inventory.json`](../config/dependency-inventory.json).
Validate them with `npm run deps:guardrails` and `npm run arch:guardrails`.
