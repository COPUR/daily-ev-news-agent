---
status: accepted
approved-by: the owner (2026-12-09), in place of the four-architect BDAT Phase-0 review
date: 2026-12-07
relates-to: ADR-0028, ADR-0027
---
# ADR-0028 addendum: reference-cleanup stage before two-speaker TTS

## Context
The transcript-conditioned ("ultimate") clone copies the room tone and any music bed in the reference recording into the generated speech. That showed up as an odd background sound on the female vocals of the first Shorts cut.

## Decision
Add a first-class pipeline stage, `reference_cleanup`, configured at `media.voice.reference_cleanup` (dashboard Voice screen):

* `vocal_separator: htdemucs` (Demucs two-stem vocals) when the tool is available
* denoise with DeepFilterNet and/or RNNoise / ffmpeg `afftdn`
* high-pass around 80 Hz
* edge-only trim and loudness normalisation
* re-transcribe the cleaned speech; the transcript of the *cleaned* reference is what TTS "ultimate" mode uses
* optional light denoise on generated sentences

If Demucs or DeepFilterNet is missing, the stage falls back to ffmpeg high-pass + `afftdn` + gate and records the tools actually used on the run. Similarity after cleanup should stay at or above 0.70 ECAPA where possible.

Publish is unchanged: the pipeline still stops at human approval.
