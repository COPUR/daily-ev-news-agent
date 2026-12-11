---
status: accepted
approved-by: Ali Çopur (2026-12-09), in place of the four-architect BDAT Phase-0 review
date: 2026-12-07
deciders: owner, application + technology architects, DEN chief
---
# ADR-0028: Anti-clipping audio pipeline (no jump cuts, no cut word starts/ends)

## Context and Problem Statement
The owner hears jump cuts and clipped word onsets and endings. Root causes found: (1) silence trimming that removed internal pauses and cut into soft consonants; (2) `atempo` speed-up (up to 8%) to fit the duration cap; (3) segment concatenation with no padding or crossfade (upstream Kızagan explicitly adds no pauses, trimming or crossfades); (4) occasional model end-of-utterance truncation; (5) continuation-mode room tone treated as speech by naive trimming.

## Decision Drivers
* Every word fully audible; no clicks at joins.
* Automatic verification, not listening alone.

## Considered Options
1. One long utterance per turn.
2. **Per-sentence synthesis + relative VAD trim with margins + padding + equal-power crossfades + edge-energy checks + re-synthesis + atempo cap** (chosen).

## Decision Outcome
Option 2, configured in `media.config.audio_qa`: `per_sentence_synthesis`; `vad_trim {rel_db: -30 (vs peak), margin_pre_ms: 120, margin_post_ms: 200}`; edge fade 20 ms on the margins only; `pad_pre_ms 120`, `pad_post_ms 180`; `sentence_gap_ms 140`; `turn_gap_ms 260`; `crossfade_ms 30` (equal-power); `edge_clip_rel_db -24`, so raw output whose first or last 25 ms is within 24 dB of the peak is flagged and re-synthesised with the next seed (max 2); `max_atempo 1.03`, so duration is fitted by dropping optional Q/A pairs and shrinking gaps, and the build fails rather than speeding up past 3%. After two-pass EBU R128 loudness (-14 LUFS, true peak -1.5 dBTP), each placed sentence is re-checked so that its first and last 60 ms are more than 30 dB below its peak (`dialogue_timeline.json.clip_check`).

### Consequences
* Good: measurable, repeatable; failures block the render.
* Bad: more TTS calls when re-synthesis triggers; slightly longer audio.
