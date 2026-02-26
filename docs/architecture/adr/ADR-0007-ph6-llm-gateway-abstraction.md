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

## Consequences
- Positive: one policy implementation path across all providers.
- Positive: stronger audit trail and safer provider switching.
- Tradeoff: gateway must be kept backward-compatible for all existing LLM callers.

## Related backlog items
- `DDD-EDA-011`
- `DDD-EDA-012`
