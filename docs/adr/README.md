# DEN media / Shorts ADRs (MADR)

Continues the numbering in `docs/architecture/` (ADR-0010..0021) and `docs/architecture/adr/`.
All are `proposed` and gated by the BDAT Phase-0 review (all four architects APPROVE) before implementation.

| ADR | Title |
|---|---|
| [ADR-0022](ADR-0022-config-domain-screen-feature-clustering.md) | Settings clustered domain → dashboard screen → feature |
| [ADR-0023](ADR-0023-shorts-9x16-default-output-profile.md) | Vertical 9:16 Shorts default output profile |
| [ADR-0024](ADR-0024-two-speaker-dialogue-format.md) | Two-speaker Q/A dialogue script format |
| [ADR-0025](ADR-0025-tone-emotion-configuration.md) | Tone / emotion multi-select; facts override tone |
| [ADR-0026](ADR-0026-voice-cloning-fidelity-and-consent.md) | Voice-cloning fidelity and consent rule |
| [ADR-0027](ADR-0027-anti-clipping-audio-pipeline.md) | Anti-clipping audio pipeline |
| [ADR-0027 addendum](ADR-0027-addendum-reference-cleanup.md) | Reference-cleanup stage (Demucs/DeepFilterNet) before TTS |
| [ADR-0028](ADR-0028-thematic-asset-store-and-licensing.md) | Thematic asset store (S3-compatible) and licensing |
| [ADR-0029](ADR-0029-x-oauth-auto-refresh-and-vault.md) | X OAuth2 auto-refresh, vault-only tokens, masking |

## Media pipeline (dynamic view)
Source diagram: `nodejs/docs/diagrams/c4-dynamic-media-shorts.puml`.

```mermaid
flowchart LR
  S[Story pipeline<br/>5N1K items] --> D[Script stage<br/>LLM 5N1K dialogue<br/>tone/emotion]
  D --> T[TTS stage<br/>2 speakers, Kizagan clone]
  T --> Q[Audio QA<br/>VAD trim, pad, crossfade,<br/>edge check, R128 -14 LUFS]
  Q --> A[Asset fetch<br/>S3 den-thematic-assets]
  A --> R[Render 9:16<br/>safe-zone captions]
  R --> H[HITL Publish<br/>editor approval]
  H --> P[X publisher<br/>vault + auto-refresh, outbox]
  C[(Config service<br/>domain/screen/feature)] -.-> D & T & Q & A & R & P
  V[(Vault<br/>X OAuth2 tokens)] -.-> P
```
