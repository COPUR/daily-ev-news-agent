# DEN-98: Local-LLM (Ollama only) 5N1K Turkish rewrite + 15-45s voice script stage
# Policy: editorial-communication-v1 + 5N1K + Turkiye relevance close + no paid LLM API fallback
@den @DEN-98 @p1 @5n1k
Feature: 5N1K Turkish rewrite and spoken voice script stage (free local Ollama only)
  As the Daily EV News editorial pipeline
  I want selected stories rewritten in Turkish using editorial-communication-v1 and 5N1K via free local Ollama only
  So that downstream voice synthesis receives a grounded 15-45s script without invented Turkish approvals or paid API calls

  Scenario: Tesla FSD Europe fixture produces valid grounded 5N1K and 15-45s voice script
    Given the 2026-12-07 RDW / France / ETSC fixture items
    When the 5N1K rewrite stage runs against a free local Ollama model
    Then the rewrite output JSON is valid with complete 5N1K fields
    And the Türkiye relevance close invents no local approval or TOGG claim
    And the spoken voice script duration is between 15 and 45 seconds
    And no paid LLM provider is invoked

  Scenario: Paid LLM configuration is rejected
    Given the 2026-12-07 RDW / France / ETSC fixture items
    When the 5N1K rewrite stage is configured with paid provider "openai"
    Then the 5N1K rewrite fails closed with a local-LLM-only policy error

  Scenario: Invented TOGG or Türkiye local approval in output is rejected
    Given the 2026-12-07 RDW / France / ETSC fixture items
    When the local Ollama model returns an invented Turkish approval claim
    Then the 5N1K rewrite fails closed with an invented-approval error
