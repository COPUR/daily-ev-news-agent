# ADR-0007: PH-6 Provider-Agnostic LLM Gateway and Policy Enforcement

## Status
Accepted

## Date
2026-02-26

## Context
LLM calls were distributed across services with provider-specific logic and inconsistent policy checks.
This risked prompt/response policy drift and weak auditability.

## Decision
Adopt a central LLM gateway boundary with provider strategy pattern:

- unified gateway interface for `local`, `huggingface`, `openai`, `xai`, `ollama`
- centralized prompt/response policy evaluation
- redacted audit snapshots attached to LLM responses and persisted in flow metadata
- optional provider-neutral thinking control; structured Ollama workflows set
  `thinking=false` so reasoning tokens cannot replace the required JSON result
- advisory news analysis stores only bounded normalized fields and cannot mutate
  deterministic taxonomy, ranking, dedup rules, approvals, or publishing state

## Consequences
- Positive: one policy implementation path across all providers.
- Positive: stronger audit trail and safer provider switching.
- Positive: local Qwen failures degrade to deterministic enrichment/dedup behavior.
- Tradeoff: gateway must be kept backward-compatible for all existing LLM callers.
- Tradeoff: local Ollama analysis is serialized per application process; horizontal
  replicas still require inference-side admission control for aggregate GPU load.

## Related backlog items
- `DDD-EDA-011`
- `DDD-EDA-012`
