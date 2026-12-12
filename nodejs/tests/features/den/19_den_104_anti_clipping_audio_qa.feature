@DEN @DEN-104 @media
Feature: No clipped words or jump cuts
  As an EV News producer
  I want per-sentence anti-clipping audio QA, EBU R128 loudness verification, and speech-to-text word checks
  So that no onset, ending, or word is clipped on the final mp4

  Scenario: Detect a clipped onset
    Given a raw sentence whose first 25 ms is within 24 dB of its peak
    When audio QA runs
    Then the sentence is re-synthesized with the next seed (max 2 retries) and the event is logged

  Scenario: Final audio passes QA
    When the final mix is produced
    Then every placed sentence starts and ends at least 30 dB below its peak
    And integrated loudness is -14 ± 1 LUFS and true peak is at most -1.5 dBTP on the final mp4
    And speech-to-text finds every scripted word
