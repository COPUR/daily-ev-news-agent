@mvp3 @den @DEN-99 @p0 @media
Feature: Config-driven TTS and video assembly settings (Twelve-Factor)
  Scenario: Default Twelve-Factor settings produce shorts_9x16, voice.mode default, subtitles, metadata strip, and shared duration caps
    When the media pipeline resolves settings from clean defaults
    Then voice.mode is "default", video_profile active is "shorts_9x16" at 1080x1920 30fps, subtitles and strip_metadata are enabled, and loudness targets -14 LUFS / -1.5 dBTP
    And duration caps match the rewrite stage (15s to 45s with hard cap 45s) and publish remains disabled

  Scenario: Clone voice mode and x_portrait_720x1280 profile propagate validated settings and shared anonymity terms to worker stages
    Given Twelve-Factor overrides set voice.mode to "clone" with safe reference WAV paths, video profile "x_portrait_720x1280", and shared anonymity terms
    When the media pipeline starts a Shorts run without explicit settings
    Then the pipeline passes the resolved clone paths, 720x1280 resolution, shared duration bounds, and anonymity terms to every stage worker

  Scenario: Path traversal in voice reference path or inverted duration bounds fail closed before stage dispatch
    When invalid reference paths or inverted duration bounds are supplied to the media pipeline
    Then the pipeline rejects the configuration before calling any stage worker
