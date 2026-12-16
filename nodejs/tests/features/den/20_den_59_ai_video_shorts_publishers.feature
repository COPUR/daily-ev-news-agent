@DEN @DEN-J4 @DEN-59 @publishing
Feature: Vertical AI video shorts publishing across YouTube Shorts, Instagram Reels, TikTok, and X
  As an EV News producer
  I want vertical Shorts packages (hooks, captions, hashtags) dispatched through per-platform ports behind the human publish gate and dry-run default
  So that no outbound short is posted without explicit owner approval and idempotent outbox tracking

  Scenario: Block Shorts dispatch until human approval is granted
    Given a validated vertical 9:16 EV news short package with hook, captions, and hashtags
    When dispatch is attempted without explicit human approval
    Then dispatch is rejected fail-closed and zero platform adapters are called

  Scenario: Idempotent dry-run dispatch across all four platforms with CloudEvents outbox
    Given the channels default to dry-run and the owner approves the short package
    When Shorts dispatch runs twice with the same idempotencyKey
    Then all four platform adapters record dry-run receipts once
    And one CloudEvents outbox event is recorded for den.shorts.dispatched.v1
