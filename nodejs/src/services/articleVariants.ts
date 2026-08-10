import type { ArticleRecord } from "../domain/persistence.js";
import { env } from "../config/env.js";
import { llmGatewayService } from "./llmGateway/index.js";
import {
  buildSteerf0cusNewsletterPrompt,
  buildSteerf0cusNewsletterRevisionPrompt,
  parseSteerf0cusNewsletterOutput,
  STEERF0CUS_NEWSLETTER_JSON_SCHEMA,
  type Steerf0cusEvidence,
} from "./editorialStyle/steerf0cusCommunication.js";

export type ArticleVariantOutput = {
  title: string;
  summary: string;
};

export type ArticleVariantResult = {
  provider: string;
  request: Record<string, unknown>;
  response: Record<string, unknown>;
  output: ArticleVariantOutput;
};

export class ArticleVariantError extends Error {}

function cleanJsonText(value: string): string {
  return String(value || "")
    .replaceAll("```json", "")
    .replaceAll("```JSON", "")
    .replaceAll("```", "")
    .trim();
}

function parseVariantJson(rawContent: string): ArticleVariantOutput | null {
  const cleaned = cleanJsonText(rawContent);
  if (!cleaned) return null;

  const tryParse = (text: string) => {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object") return null;
    const title = (parsed as any).title;
    const summary = (parsed as any).summary;
    if (typeof title !== "string" || typeof summary !== "string") return null;
    const normalizedTitle = title.trim();
    const normalizedSummary = summary.trim();
    if (!normalizedTitle || !normalizedSummary) return null;
    return { title: normalizedTitle, summary: normalizedSummary };
  };

  try {
    const direct = tryParse(cleaned);
    if (direct) return direct;
  } catch {
    // continue
  }

  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return tryParse(cleaned.slice(start, end + 1));
  } catch {
    return null;
  }
}

function buildPrompt(args: {
  sourceLanguage: string;
  targetLanguage: string;
  tone: string;
  contextLevel: string;
  article: Pick<ArticleRecord, "title" | "summary" | "fullText" | "url" | "extractedFacts" | "entities">;
}): string {
  const target = String(args.targetLanguage || "tr").trim().toLowerCase();
  if (target === "tr") {
    return buildSteerf0cusNewsletterPrompt({
      title: args.article.title,
      url: args.article.url,
      summary: args.article.summary,
      fullText: args.article.fullText,
      facts: args.article.extractedFacts,
      entities: args.article.entities,
      sourceLanguage: args.sourceLanguage,
      targetLanguage: target,
      tone: args.tone,
      contextLevel: args.contextLevel,
    });
  }
  const languageLabel = target === "tr" ? "Turkish (Turkiye Turkcesi)" : target;
  const tone = String(args.tone || "playful").trim().toLowerCase();
  const contextLevel = String(args.contextLevel || "turkish,daily,automotive,ev").trim().toLowerCase();

  // Keep prompts compact to reduce latency and cost; we provide facts as JSON strings.
  const facts = JSON.stringify(args.article.extractedFacts ?? {});
  const entities = JSON.stringify(args.article.entities ?? {});
  const sourceText = [
    `title=${args.article.title}`,
    `url=${args.article.url}`,
    `summary=${String(args.article.summary || "")}`,
    `facts_json=${facts}`,
    `entities_json=${entities}`,
  ].join("\n");

  return [
    "You are an automotive news editor.",
    `Rewrite the news into ${languageLabel}.`,
    "Output ONLY strict JSON with keys: title, summary.",
    "Do not include markdown code fences or extra keys.",
    "Rules:",
    "- Do not invent facts. Use only the provided title/summary/facts/entities.",
    "- Keep summary <= 500 characters.",
    "- Keep it suitable for a daily EV newsletter digest.",
    `Tone: ${tone}`,
    `Context level: ${contextLevel}`,
    `Source language: ${String(args.sourceLanguage || "en").trim().toLowerCase()}`,
    "Input:",
    sourceText,
  ].join("\n\n");
}

function truncateText(value: string, max = 3200): string {
  const text = String(value || "").trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max)}...`;
}

export function buildTurkishLocalLlmPrompt(args: {
  article: Pick<ArticleRecord, "title" | "summary" | "fullText" | "url" | "extractedFacts" | "entities">;
}): string {
  return buildSteerf0cusNewsletterPrompt({
    title: args.article.title,
    url: args.article.url,
    summary: args.article.summary,
    fullText: truncateText(String(args.article.fullText || ""), 6_000),
    facts: args.article.extractedFacts,
    entities: args.article.entities,
    sourceLanguage: "auto",
    targetLanguage: "tr",
    tone: "playful",
    contextLevel: "engineering,technology-investing,development,ev,ai",
  });
}

export function parseTurkishLocalLlmOutput(raw: string, fallbackTitle: string, articleUrl: string): ArticleVariantOutput | null {
  return parseSteerf0cusNewsletterOutput(raw, { title: fallbackTitle, url: articleUrl });
}

export async function generateArticleVariant(args: {
  article: ArticleRecord;
  sourceLanguage: string;
  targetLanguage: string;
  tone: string;
  contextLevel: string;
}): Promise<ArticleVariantResult> {
  const provider = env.LLM_PROVIDER;
  const prompt = buildPrompt({
    sourceLanguage: args.sourceLanguage,
    targetLanguage: args.targetLanguage,
    tone: args.tone,
    contextLevel: args.contextLevel,
    article: args.article,
  });
  const localTurkishPrompt = buildTurkishLocalLlmPrompt({ article: args.article });

  const request = {
    provider,
    model:
      provider === "openai"
        ? env.OPENAI_MODEL
        : provider === "ollama"
          ? env.OLLAMA_MODEL
          : provider === "huggingface"
            ? env.HUGGINGFACE_MODEL_ID
            : provider === "xai"
              ? env.XAI_MODEL
              : "none",
    source_language: args.sourceLanguage,
    target_language: args.targetLanguage,
    tone: args.tone,
    context_level: args.contextLevel,
    prompt,
    local_turkish_prompt: localTurkishPrompt,
    article_id: args.article.id,
    article_url: args.article.url,
  };
  const policyAudits: Record<string, unknown>[] = [];

  const tryProvider = async (
    which: "local_llm" | "huggingface" | "openai" | "xai" | "ollama",
    activePrompt: string,
  ): Promise<{
    used: "local_llm" | "huggingface" | "openai" | "xai" | "ollama";
    raw: string;
    model: string;
    endpointUrl: string | null;
    policyAudit: Record<string, unknown> | null;
  }> => {
    if (which === "local_llm") {
      const completion = await llmGatewayService.runChat({
        provider: "local",
        endpointUrl: env.LOCAL_LLM_BASE_URL,
        model: env.LOCAL_LLM_MODEL,
        messages: [{ role: "user", content: activePrompt }],
        temperature: 0.6,
        maxTokens: 1200,
        jsonSchema: STEERF0CUS_NEWSLETTER_JSON_SCHEMA,
        timeoutMs: env.LOCAL_LLM_TIMEOUT_SECONDS * 1000,
      });
      return {
        used: "local_llm",
        raw: String(completion.content || ""),
        model: completion.model,
        endpointUrl: completion.endpointUrl,
        policyAudit: completion.policyAudit ? (completion.policyAudit as unknown as Record<string, unknown>) : null,
      };
    }

    const completion = await llmGatewayService.runPrompt({
      provider: which,
      prompt: activePrompt,
      timeoutMs: env.REQUEST_TIMEOUT_SECONDS * 1000,
      temperature: which === "huggingface" ? env.HUGGINGFACE_TEMPERATURE : 0.2,
      maxTokens: which === "huggingface" ? 800 : undefined,
      ...(which === "huggingface"
        ? {
            endpointUrl: env.HUGGINGFACE_ENDPOINT_URL,
            topP: env.HUGGINGFACE_TOP_P,
            topK: env.HUGGINGFACE_TOP_K,
            minP: env.HUGGINGFACE_MIN_P,
          }
        : {}),
      ...(which === "ollama" ? { format: "json" as const, thinking: false } : {}),
    });
    return {
      used: which,
      raw: String(completion.content || ""),
      model: completion.model,
      endpointUrl: completion.endpointUrl,
      policyAudit: completion.policyAudit ? (completion.policyAudit as unknown as Record<string, unknown>) : null,
    };
  };

  const retryPrompt = [
    prompt,
    "Important correction:",
    "Return ONLY valid JSON object with exact keys title, summary.",
    "summary must be one JSON string, not an array, and must satisfy every section and length rule above.",
    "No explanations, no extra keys, no code fences.",
  ].join("\n\n");

  const targetLanguage = String(args.targetLanguage || "").trim().toLowerCase();
  const evidence: Steerf0cusEvidence = {
    title: args.article.title,
    url: args.article.url,
    summary: args.article.summary,
    fullText: args.article.fullText,
    facts: args.article.extractedFacts,
    entities: args.article.entities,
  };
  const parseForTarget = (raw: string) => targetLanguage === "tr"
    ? parseSteerf0cusNewsletterOutput(raw, evidence)
    : parseVariantJson(raw);

  const parseWithRetry = async (
    raw: string,
    providerUsed: "local_llm" | "huggingface" | "openai" | "xai" | "ollama",
  ) => {
    let parsed = parseForTarget(raw);
    if (parsed) return { parsed, raw };

    // retry once with stricter instruction
    const retried = await tryProvider(providerUsed, retryPrompt);
    if (retried.policyAudit) {
      policyAudits.push(retried.policyAudit);
    }
    const raw2 = retried.raw;

    parsed = parseForTarget(raw2);
    if (parsed) return { parsed, raw: raw2 };
    return { parsed: null, raw: raw2 };
  };

  let lastError: unknown = null;
  const chain: Array<"local_llm" | "huggingface" | "openai" | "xai" | "ollama"> = [];
  const localConfigured = Boolean(String(env.LOCAL_LLM_BASE_URL || "").trim());
  if (targetLanguage === "tr" && localConfigured) {
    chain.push("local_llm");
  }
  if (provider === "huggingface") {
    chain.push("huggingface");
    if (env.OPENAI_API_KEY) chain.push("openai");
  } else if (provider === "openai") {
    chain.push("openai");
  } else if (provider === "xai") {
    chain.push("xai");
  } else if (provider === "ollama") {
    chain.push("ollama");
  } else {
    // Keep local-first Turkish conversion usable even if LLM_PROVIDER is not configured.
    if (!chain.length) {
      if (env.OPENAI_API_KEY) chain.push("openai");
      else if (env.XAI_API_KEY) chain.push("xai");
      else if (env.HUGGINGFACE_API_KEY) chain.push("huggingface");
      else if (String(env.OLLAMA_BASE_URL || "").trim()) chain.push("ollama");
    }
    if (!chain.length) {
      throw new ArticleVariantError("LLM_PROVIDER is not configured for article variants");
    }
  }

  for (const which of chain) {
    try {
      const { used, raw, model, endpointUrl, policyAudit } = await tryProvider(which, prompt);
      if (policyAudit) {
        policyAudits.push(policyAudit);
      }
      let candidateRaw = raw;
      let rewritePasses = 1;
      if (used === "local_llm" && targetLanguage === "tr") {
        const revised = await tryProvider(used, buildSteerf0cusNewsletterRevisionPrompt({
          ...evidence,
          candidate: raw,
        }));
        if (revised.policyAudit) policyAudits.push(revised.policyAudit);
        candidateRaw = revised.raw;
        rewritePasses = 2;
        if (!parseForTarget(candidateRaw)) {
          const repaired = await tryProvider(used, [
            buildSteerf0cusNewsletterRevisionPrompt({ ...evidence, candidate: candidateRaw }),
            "Critical format correction: 'Neden önemli?' must contain exactly two separate sentences, each ending with a period. Keep exactly title and summary keys.",
          ].join("\n\n"));
          if (repaired.policyAudit) policyAudits.push(repaired.policyAudit);
          candidateRaw = repaired.raw;
          rewritePasses = 3;
        }
      }
      const parsedAttempt = used === "local_llm"
        ? { parsed: parseForTarget(candidateRaw), raw: candidateRaw }
        : await parseWithRetry(candidateRaw, used);
      if (!parsedAttempt.parsed) {
        throw new ArticleVariantError(`Article variant model did not return valid JSON (provider=${used})`);
      }

      return {
        provider: used,
        request,
        response: {
          raw: parsedAttempt.raw,
          model,
          endpoint_url: endpointUrl,
          policy_audits: policyAudits,
          rewrite_passes: rewritePasses,
        },
        output: parsedAttempt.parsed,
      };
    } catch (error) {
      lastError = error;
    }
  }

  if (lastError instanceof Error) {
    throw lastError;
  }
  throw new ArticleVariantError("Article variant generation failed");
}
