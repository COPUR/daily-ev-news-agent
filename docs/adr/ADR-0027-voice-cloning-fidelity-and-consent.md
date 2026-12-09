---
status: accepted
approved-by: Ali Çopur (2026-12-09), in place of the four-architect BDAT Phase-0 review
date: 2026-12-07
deciders: owner, data + technology architects, DEN chief
---
# ADR-0027: Voice cloning fidelity (Kızagan "ultimate" conditioning) and the consent rule

## Context and Problem Statement
The owner heard that the first clone did not sound like the sample. Measurement confirmed it: Kızagan-TTS (VoxCPM2 fine-tune, 48 kHz mono output, references resampled to 16 kHz internally) in **reference-only** mode scored almost the same as no reference at all (ECAPA cosine about 0.10 vs 0.06 for the female voice; the earlier male clone scored 0.149 vs default 0.147). The reference was passed and encoded (prompt-cache mode `reference`, `ref_audio_feat` present) but conditioning was weak.

## Decision Drivers
* Similarity measured with two independent free local encoders (resemblyzer, SpeechBrain ECAPA-VoxCeleb) against the clean full sample; cross-speaker control male vs female refs: ECAPA 0.10.
* Clean word boundaries and stable timbre per sentence.
* Only voices with recorded owner consent may be cloned.

## Considered Options
1. Reference-only, full 20–33 s sample.
2. Reference-only, best clean 9–12 s sentence.
3. **"Ultimate" cloning: `reference_wav_path` + `prompt_wav_path` + exact `prompt_text` transcript of the same clean sentence, cfg 2.5, 16 steps** (chosen).
4. Speaker-adapter / LoRA fine-tune on consented samples (future).

## Decision Outcome
Option 3 (scores in `voice_eval.json`; female: ultimate cfg 2.5 ECAPA 0.73 / resemblyzer 0.89 vs reference-only 0.10 / 0.55). Reference prep: mono, keep 48 kHz source, high-pass 70 Hz, light FFT denoise, edge-only trim (never remove internal pauses), -20 LUFS, one clean full sentence with an ASR transcript corrected by hand. Super-resolution off: output is already 48 kHz and the bottleneck is conditioning, not bandwidth. Every TTS call is logged (`tts_calls.jsonl`: reference/prompt paths, cfg, steps, seed, prompt-cache mode and `ref_audio_feat` shape) as proof that cloning was applied.

**Consent rule:** a voice may be cloned only with a dated owner-consent record in config (`tts_voice.voices.<id>.consent`); female sample consent confirmed by the owner 2026-12-07 08:46. Raw samples and transcripts stay local (gitignored), never in the repo.

### Consequences
* Good: real speaker likeness; proof is auditable.
* Bad: continuation mode copies the reference room tone and pace (slower speech, about +30% duration) and is about 2x slower to synthesise; mitigated by audio QA (ADR-0028).

## More Information — improvement path for Kızagan
1. LoRA speaker adapter on the consented samples (10–30 min of clean speech per voice; 1–2 days on a rented GPU or several days on the Mac; expected ECAPA > 0.8).
2. Record 2–3 min of clean, studio-like reference per voice (no room tone) so continuation copies less noise.
3. Emotion conditioning: fine-tune with emotion-tagged Turkish data or use the parenthesised style prefix once adherence is measured.
4. Per-sentence caching and MPS/CUDA batching to cut synthesis time.
