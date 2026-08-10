import { describe, expect, it } from "vitest";
import {
  LlmPolicyViolationError,
  assertPolicyAllowed,
  buildPromptPolicyAudit,
  buildResponsePolicyAudit,
  createLlmPolicyAuditSnapshot,
} from "../src/services/llmGateway/policy.js";

describe("llm policy engine", () => {
  const fakeOpenAiToken = () => ["sk", "secretvalue000001"].join("-");
  const fakeHuggingFaceToken = () => ["hf", "secret123456789"].join("_");
  const fakeGithubToken = () => ["ghp", "abcdefghijklmnopqrstuvwxy12345"].join("_");

  it("accepts clean prompt and response payloads", () => {
    const promptAudit = buildPromptPolicyAudit({
      text: "SYSTEM: You are an EV editor. USER: Summarize the top battery updates.",
    });
    const responseAudit = buildResponsePolicyAudit({
      text: '{"headline":"Daily EV Brief","content_markdown":"# Daily EV Brief","content_text":"Daily EV Brief"}',
    });

    expect(promptAudit.evaluation.allowed).toBe(true);
    expect(responseAudit.evaluation.allowed).toBe(true);
    expect(() => assertPolicyAllowed(promptAudit)).not.toThrow();
    expect(() => assertPolicyAllowed(responseAudit)).not.toThrow();
  });

  it("blocks prompt payloads that include secret-like literals", () => {
    const promptAudit = buildPromptPolicyAudit({
      text: "Use this key sk-test1234567890abcdef for the call",
    });

    expect(promptAudit.evaluation.allowed).toBe(false);
    expect(promptAudit.evaluation.blockedClauseIds).toContain("prompt.safety.no_secret_literals");
    expect(() => assertPolicyAllowed(promptAudit)).toThrow(LlmPolicyViolationError);
  });

  it("does not flag long URL slugs as secret literals", () => {
    const promptAudit = buildPromptPolicyAudit({
      text: "URL: https://automobilwoche.de/autohersteller/amw-exporte-der-autoindustrie-nach-china-brechen-ein",
    });

    expect(promptAudit.evaluation.allowed).toBe(true);
    expect(promptAudit.evaluation.blockedClauseIds).not.toContain("prompt.safety.no_secret_literals");
  });

  it("does not flag dated article URL paths as base64-like secrets", () => {
    const promptAudit = buildPromptPolicyAudit({
      text: "Source: https://electrive.com/2026/08/06/volvo-ex60-in-first-test-silence-is-its-greatest-strength",
    });

    expect(promptAudit.evaluation.allowed).toBe(true);
    expect(promptAudit.evaluation.blockedClauseIds).not.toContain("prompt.safety.no_secret_literals");
  });

  it("still blocks sensitive query parameters in URLs", () => {
    const promptAudit = buildPromptPolicyAudit({
      text: "Source: https://example.com/story?access_token=ordinary-value",
    });

    expect(promptAudit.evaluation.allowed).toBe(false);
    expect(promptAudit.evaluation.blockedClauseIds).toContain("prompt.safety.no_secret_literals");
  });

  it("creates redacted audit snapshots for request and response payloads", () => {
    const promptAudit = buildPromptPolicyAudit({ text: "Generate summary" });
    const responseAudit = buildResponsePolicyAudit({ text: "OK" });

    const audit = createLlmPolicyAuditSnapshot({
      useCase: "unit.test",
      provider: "openai",
      model: "gpt-4o-mini",
      endpointUrl: "https://api.openai.com/v1/chat/completions",
      startedAtMs: Date.now() - 12,
      prompt: promptAudit,
      response: responseAudit,
      requestPayload: {
        headers: {
          Authorization: `Bearer ${fakeOpenAiToken()}`,
        },
        body: {
          api_key: ["sk", "secretvalue000002"].join("-"),
          prompt: "Generate summary",
        },
      },
      responsePayload: {
        output: "safe response",
        access_token: fakeHuggingFaceToken(),
      },
      metadata: {
        note: "test",
        secret: fakeGithubToken(),
      },
    });

    expect(audit.policyVersion).toBeGreaterThan(0);
    expect(audit.decision).toBe("allow");
    expect(String((audit.requestSnapshot as any)?.headers?.Authorization)).toBe("[REDACTED]");
    expect(String((audit.requestSnapshot as any)?.body?.api_key)).toBe("[REDACTED]");
    expect(String((audit.responseSnapshot as any)?.access_token)).toBe("[REDACTED]");
    expect(String((audit.metadata as any)?.secret)).toBe("[REDACTED]");
  });
});
