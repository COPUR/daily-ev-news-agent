# Engineering Harness

## Guides and Sensors

The engineering harness makes repository changes safer for people and coding
agents. A guide is feedforward control: it steers a change before implementation.
A sensor is feedback control: it produces evidence after a change.

| Regulation goal | Guides | Deterministic sensors | Inferential sensors |
| --- | --- | --- | --- |
| Maintainability | `AGENTS.md`, local service patterns, ADRs | TypeScript build, unit tests, dependency guardrail | Advisory review for semantic duplication or unnecessary complexity |
| Architecture fitness | DDD/hex and eventing documentation | Architecture, boundary, DDD, migration, and repository-hygiene checks | Advisory design review for new cross-boundary behaviour |
| Product behaviour | Task specs and approved fixtures | Contract tests, UAT, harness evaluation fixtures | Human editorial review and narrowly-scoped quality sampling |
| Security and operations | Secret and mutation rules, Kubernetes manifests | CodeQL, DLP tests, container/Kubernetes validation, health checks | Log and response-quality anomaly triage |

## Feedback Timing

1. Before or during an implementation: read `AGENTS.md`; run focused tests.
2. Before integration: run `npm run verify:fast`.
3. In CI: run the full unit, UAT, eventing, Docker, and CodeQL controls.
4. Continuously: review scheduled CodeQL and future drift/operational sensors.

## Repeated Failure Rule

When a defect repeats, do not rely on a reminder alone. Add a fixture, a test,
a policy clause, a static guardrail, an architecture rule, or a concise guide so
the same class of defect becomes less likely and easier to detect.
