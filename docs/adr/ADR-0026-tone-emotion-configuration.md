---
status: accepted
approved-by: the owner (2026-12-09), in place of the four-architect BDAT Phase-0 review
date: 2026-12-07
deciders: owner, business architect, DEN chief, UI/UX (application architect)
---
# ADR-0026: Tone and emotion as a dashboard multi-select that never overrides facts

## Context and Problem Statement
The owner wants an exciting, good-news ("heyecanlı, müjdeleyici") tone, selectable per story on the dashboard as an emotion multi-checkbox.

## Decision Drivers
* Tone must not change numbers, dates or claims.
* Must drive both the script LLM and (optionally) the TTS style.

## Considered Options
1. Hard-coded tone in the prompt.
2. **`editorial.config.tone` with `emotions_available`, `emotions_selected`, `intensity`, `facts_override_tone`, `tts_style_hint`** (chosen).

## Decision Outcome
Option 2. Emotions: heyecan, müjde, merak, güven, aciliyet, nötr (multi-select). The script stage injects selected emotions and intensity into the 5N1K dialogue prompt; a fact-check gate compares numbers/dates to sources. TTS style uses the VoxCPM2 parenthesised instruction prefix only when `tts_voice.style_prefix: true`, because instruction adherence is unmeasured upstream and in our tests the prefix did not raise speaker similarity; the default carries emotion through wording and punctuation.

### Consequences
* Good: one checkbox group drives copy tone; facts protected.
* Bad: prosody-level emotion is limited until emotion conditioning is trained (see ADR-0027 improvement path).
