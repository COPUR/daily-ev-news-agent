@DEN @DEN-J4 @DEN-119 @publishing
Feature: Align Shorts run bridge with RenditionSpec profile and dialogue turns
  As an EV News producer
  I want buildShortPackageFromMediaRun aligned with RenditionSpec.profile, audio_qa timeline_fit duration, and dialogue turns
  So that vertical 9:16 dimensions, duration, and structured turn captions flow accurately to Shorts publishing

  Scenario: Extract rendition profile, timeline duration, and structured turns
    Given a MediaPipelineRun with RenditionSpec profile shorts_9x16, audio_qa timeline_fit duration, and dialogue turns
    When buildShortPackageFromMediaRun converts the run
    Then it uses profile dimensions, timeline_fit.totalDurationS, and structured turn captions
