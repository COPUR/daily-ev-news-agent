# Integration Map

```mermaid
flowchart LR
    input["Dashboard / API / scheduler"] --> http["Validated HTTP or command boundary"]
    http --> apps["Bounded-context application services"]
    apps --> ports["Domain ports"]
    ports --> mongo["Mongoose infrastructure adapters"]
    mongo --> db["MongoDB rs0 authority"]
    db --> outbox["Transactional outbox"]
    outbox --> delivery["Kafka / RabbitMQ"]
    delivery --> consumers["Consumers; durable inbox where implemented"]
    apps --> llm["LLM gateway"]
    llm --> providers["Local / hosted models"]
    apps --> external["Source / search / X adapters"]
    db -. versioned projection .-> derived["Redis / Elasticsearch"]
```

| Boundary | Contract | Failure rule |
| --- | --- | --- |
| HTTP/dashboard | Validated typed requests; OAuth/DPoP or internal auth where required | Reject before application mutation |
| News/CPO connectors | Bounded HTTPS/RSS/HTML/JSON inputs treated as untrusted | Retry conservatively or record explicit failure |
| LLM gateway | Task policy, DLP, structured output, redacted audit | No tool or publication authority; safe fallback/failure |
| MongoDB | Native repository operations and local transactions | Fail promptly; buffering is disabled |
| Event brokers | Canonical envelope, stable idempotency key, at-least-once delivery | MongoDB outbox remains authoritative during outage |
| Redis/search | Cache-aside or versioned projection | Miss/replay; never enter correctness decisions |
| X API | Explicitly authorized, deduplicated side effect | Ambiguous result becomes `uncertain`, blocking automatic retry |

Cross-collection reads use bounded indexed aggregations. Write services operate
on aggregate-owned documents and explicit references rather than an SQL-shaped
compatibility layer.

Consumer offsets describe dispatch progress; they do not deduplicate a business
effect. Every external consumer that mutates authority must add a durable inbox
claim in the same local transaction as its effect. Complete coverage is tracked
as `PLAT-002`.
