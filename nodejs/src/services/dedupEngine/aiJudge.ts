import { env } from "../../config/env.js";
import { llmGatewayService, type LlmGatewayProvider } from "../llmGateway/index.js";
import type { Candidate, DedupAiAdjudication, DedupAiJudge, DedupPairDecision } from "./domain.js";

type ConfiguredDedupAiProvider = "none" | "local" | "openai" | "ollama";

const TOKEN_LIKE_RE = /(hf_[A-Za-z0-9]{10,}|sk-[A-Za-z0-9_-]{10,}|ghp_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})/g;
const JWT_LIKE_RE = /([A-Za-z0-9_-]{12,})\.([A-Za-z0-9_-]{12,})\.([A-Za-z0-9_-]{12,})/g;
const BASE64_LIKE_RE = /[A-Za-z0-9%+/_=-]{48,}/g;

function normalizeProvider(raw: unknown): ConfiguredDedupAiProvider {
  const value = String(raw || "").trim().toLowerCase();
  if (value === "local") return "local";
  if (value === "openai") return "openai";
  if (value === "ollama") return "ollama";
  return "none";
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function shorten(text: string, maxChars: number): string {
  const compact = String(text || "")
    .replace(/\s+/g, " ")
    .trim();
  if (compact.length <= maxChars) return compact;
  return `${compact.slice(0, Math.max(0, maxChars - 3))}...`;
}

function scrubSensitiveLiterals(text: string): string {
  return String(text || "")
    .replace(TOKEN_LIKE_RE, "[REDACTED_TOKEN]")
    .replace(JWT_LIKE_RE, "[REDACTED_JWT]")
    .replace(BASE64_LIKE_RE, "[REDACTED_BLOB]");
}

function sanitizeUrl(raw: string): string {
  const source = String(raw || "").trim();
  if (!source) return "";
  try {
    const parsed = new URL(source);
    return shorten(scrubSensitiveLiterals(`${parsed.origin}${parsed.pathname}`), 220);
  } catch {
    return shorten(scrubSensitiveLiterals(source), 220);
  }
}

function compactArticleSnapshot(article: Candidate): Record<string, unknown> {
  return {
    id: article.id,
    title: shorten(scrubSensitiveLiterals(article.title), 220),
    normalizedUrl: sanitizeUrl(article.normalizedUrl),
    publishedAt: article.publishedAt ? new Date(article.publishedAt).toISOString() : null,
    snippet: shorten(scrubSensitiveLiterals(article.content), 420),
  };
}

function normalizeVerdict(raw: unknown): "duplicate" | "not_duplicate" | "ambiguous" {
  const value = String(raw || "").trim().toLowerCase();
  if (["duplicate", "dup", "yes", "same", "match"].includes(value)) return "duplicate";
  if (["not_duplicate", "not-duplicate", "different", "no", "unique", "distinct"].includes(value)) return "not_duplicate";
  return "ambiguous";
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const text = String(raw || "").trim();
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        const parsed = JSON.parse(text.slice(start, end + 1));
        return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

function parseAiDecision(raw: string, provider: string, model: string): DedupAiAdjudication {
  const parsed = extractJsonObject(raw);
  if (!parsed) {
    throw new Error("dedup_ai_invalid_json_response");
  }
  const verdict = normalizeVerdict(parsed.decision ?? parsed.verdict);
  const confidence = clamp01(Number(parsed.confidence));
  const reason = shorten(scrubSensitiveLiterals(String(parsed.reason || parsed.rationale || "")), 180);
  return {
    verdict,
    confidence,
    reason,
    provider,
    model,
  };
}

function normalizeEndpointUrl(raw: unknown): string | undefined {
  const value = String(raw || "").trim();
  return value ? value : undefined;
}

function providerToGateway(provider: ConfiguredDedupAiProvider): LlmGatewayProvider {
  if (provider === "local") return "local";
  if (provider === "openai") return "openai";
  return "ollama";
}

function promptMessages(args: {
  candidate: Candidate;
  primary: Candidate;
  deterministic: DedupPairDecision;
}) {
  const payload = {
    instruction: "Decide if two news items represent the same event. Return JSON only.",
    outputSchema: {
      decision: "duplicate | not_duplicate | ambiguous",
      confidence: "number between 0 and 1",
      reason: "short explanation <= 140 chars",
    },
    deterministic: {
      rule: args.deterministic.rule,
      verdict: args.deterministic.verdict,
      score: args.deterministic.score,
      strongSignals: args.deterministic.strongSignals,
      weakSignals: args.deterministic.weakSignals,
      metrics: args.deterministic.metrics,
    },
    candidate: compactArticleSnapshot(args.candidate),
    primary: compactArticleSnapshot(args.primary),
  };

  return [
    {
      role: "system" as const,
      content:
        "You are a strict news dedup adjudicator. Output one JSON object only. Never output markdown or extra text.",
    },
    {
      role: "user" as const,
      content: JSON.stringify(payload),
    },
  ];
}

function warn(message: string, payload: Record<string, unknown>) {
  const detail = JSON.stringify(payload);
  process.stderr.write(`[dedup-ai] ${message} ${detail}\n`);
}

export function createConfiguredDedupAiJudge(): DedupAiJudge | null {
  const provider = normalizeProvider((env as Record<string, unknown>).DEDUP_AI_PROVIDER);
  if (provider === "none") {
    return null;
  }

  const gatewayProvider = providerToGateway(provider);
  const model = String((env as Record<string, unknown>).DEDUP_AI_MODEL || "").trim() || undefined;
  const endpointUrl = normalizeEndpointUrl((env as Record<string, unknown>).DEDUP_AI_ENDPOINT_URL);
  const timeoutMs = Math.max(2_000, Math.floor(Number((env as Record<string, unknown>).DEDUP_AI_TIMEOUT_SECONDS || 15) * 1000));
  const maxTokens = Math.max(120, Math.floor(Number((env as Record<string, unknown>).DEDUP_AI_MAX_TOKENS || 260)));
  const temperature = Number((env as Record<string, unknown>).DEDUP_AI_TEMPERATURE || 0);

  return async (args) => {
    try {
      const response = await llmGatewayService.runChat({
        provider: gatewayProvider,
        endpointUrl,
        model,
        temperature: Number.isFinite(temperature) ? temperature : 0,
        maxTokens,
        timeoutMs,
        format: "json",
        thinking: false,
        messages: promptMessages(args),
      });
      const resolvedModel = String(response.model || model || "unknown");
      return parseAiDecision(response.content, provider, resolvedModel);
    } catch (error) {
      warn("dedup_ai_adjudication_failed", {
        provider,
        model: model || null,
        endpointUrl: endpointUrl || null,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  };
}
