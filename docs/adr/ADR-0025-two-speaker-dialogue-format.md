---
status: accepted
approved-by: the owner (2026-12-09), in place of the four-architect BDAT Phase-0 review
date: 2026-12-07
deciders: owner, business + application architects, DEN chief
---
# ADR-0025: Two-speaker Q/A dialogue as the default news script format

## Context and Problem Statement
The owner wants the news told as a conversation: a female anchor explains the story (5N1K: what, who, where, when, why, how) and a male co-host asks short, survey-style questions. Target length 42–45 s.

## Decision Drivers
* Engagement on short-form video; questions act as chapter hooks.
* Facts must stay grounded (≥2 sources, no invented numbers or local approvals).
* Duration must fit without speeding up speech.

## Considered Options
1. Single narrator (previous).
2. **Two-speaker Q/A with roles from config** (chosen).
3. Free-form multi-speaker.

## Decision Outcome
Option 2. Config `editorial.story_pipeline.dialogue`: `enabled`, `format: two_speaker_qa`, `roles` (anchor → female_clone, questioner → male_clone), `turn_order` (questioner opens), `max_turns`, `max_question_words`, `drop_optional_pairs_to_fit`. The LLM 5N1K stage emits turns `{role, theme, text, head, sub, optional}`; each answer carries a `theme` used for background assets. Length is fitted by dropping optional Q/A pairs, then shrinking turn gaps (≥160 ms); `atempo` is capped at 1.03.

### Consequences
* Good: more engaging; questions double as captions/hooks.
* Bad: two voices to clone and QA; more TTS calls (≈2x).
