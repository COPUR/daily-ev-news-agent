@DEN-103
Feature: High-fidelity two-voice synthesis
  Scenario: Clone only consented voices
    Given a voice without a consent record in tts_voice.voices
    When synthesis is requested with that voice
    Then the job fails with "consent required"

  Scenario: Similarity gate
    Given the female and male reference samples
    When the TTS stage synthesizes the dialogue
    Then ECAPA cosine to the reference is at least 0.65 per voice, else the stage fails
    And every call is logged with prompt-cache mode and reference feature shape, without secrets
