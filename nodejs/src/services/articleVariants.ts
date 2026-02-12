import axios from "axios";
import OpenAI from "openai";
import type { Article } from "@prisma/client";
import { env } from "../config/env.js";
import { runHuggingFacePrompt } from "./huggingface.js";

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
  article: Pick<Article, "title" | "summary" | "fullText" | "url" | "extractedFactsJson" | "entitiesJson">;
}): string {
  const target = String(args.targetLanguage || "tr").trim().toLowerCase();
  const languageLabel = target === "tr" ? "Turkish (Turkiye Turkcesi)" : target;
  const tone = String(args.tone || "playful").trim().toLowerCase();
  const contextLevel = String(args.contextLevel || "turkish,daily,automotive,ev").trim().toLowerCase();

  // Keep prompts compact to reduce latency and cost; we provide facts as JSON strings.
  const facts = String(args.article.extractedFactsJson || "");
  const entities = String(args.article.entitiesJson || "");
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

async function callHuggingFace(prompt: string): Promise<string> {
  if (!env.HUGGINGFACE_API_KEY) {
    throw new ArticleVariantError("HUGGINGFACE_API_KEY is missing");
  }
  return runHuggingFacePrompt({
    apiKey: env.HUGGINGFACE_API_KEY,
    modelId: env.HUGGINGFACE_MODEL_ID,
    endpointUrl: env.HUGGINGFACE_ENDPOINT_URL,
    prompt,
    timeoutMs: env.REQUEST_TIMEOUT_SECONDS * 1000,
    temperature: env.HUGGINGFACE_TEMPERATURE,
    topP: env.HUGGINGFACE_TOP_P,
    topK: env.HUGGINGFACE_TOP_K,
    minP: env.HUGGINGFACE_MIN_P,
    maxTokens: 800,
  });
}

async function callOpenAI(prompt: string): Promise<string> {
  if (!env.OPENAI_API_KEY) {
    throw new ArticleVariantError("OPENAI_API_KEY is missing");
  }
  const client = new OpenAI({ apiKey: env.OPENAI_API_KEY });
  const response = await client.chat.completions.create({
    model: env.OPENAI_MODEL,
    temperature: 0.2,
    messages: [{ role: "user", content: prompt }],
  });
  return String(response.choices[0]?.message?.content || "");
}

async function callOllama(prompt: string): Promise<string> {
  const response = await axios.post(
    `${env.OLLAMA_BASE_URL.replace(/\/$/, "")}/api/generate`,
    { model: env.OLLAMA_MODEL, prompt, stream: false, format: "json" },
    { timeout: env.REQUEST_TIMEOUT_SECONDS * 1000 },
  );
  return String(response.data?.response || "");
}

export async function generateArticleVariant(args: {
  article: Article;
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
    article_id: args.article.id,
    article_url: args.article.url,
  };

  const tryProvider = async (which: "huggingface" | "openai" | "ollama"): Promise<{ used: string; raw: string }> => {
    if (which === "huggingface") return { used: "huggingface", raw: await callHuggingFace(prompt) };
    if (which === "openai") return { used: "openai", raw: await callOpenAI(prompt) };
    return { used: "ollama", raw: await callOllama(prompt) };
  };

  const retryPrompt = [
    prompt,
    "Important correction:",
    "Return ONLY valid JSON object with exact keys title, summary.",
    "No explanations, no extra keys, no code fences.",
  ].join("\n\n");

  const parseWithRetry = async (raw: string, providerUsed: string) => {
    let parsed = parseVariantJson(raw);
    if (parsed) return { parsed, raw };

    // retry once with stricter instruction
    let raw2 = raw;
    if (providerUsed === "huggingface") raw2 = await callHuggingFace(retryPrompt);
    else if (providerUsed === "openai") raw2 = await callOpenAI(retryPrompt);
    else raw2 = await callOllama(retryPrompt);

    parsed = parseVariantJson(raw2);
    if (parsed) return { parsed, raw: raw2 };
    return { parsed: null, raw: raw2 };
  };

  let lastError: unknown = null;
  const chain: Array<"huggingface" | "openai" | "ollama"> = [];
  if (provider === "huggingface") {
    chain.push("huggingface");
    if (env.OPENAI_API_KEY) chain.push("openai");
  } else if (provider === "openai") {
    chain.push("openai");
  } else if (provider === "ollama") {
    chain.push("ollama");
  } else {
    throw new ArticleVariantError("LLM_PROVIDER is not configured for article variants");
  }

  for (const which of chain) {
    try {
      const { used, raw } = await tryProvider(which);
      const parsedAttempt = await parseWithRetry(raw, used);
      if (!parsedAttempt.parsed) {
        throw new ArticleVariantError(`Article variant model did not return valid JSON (provider=${used})`);
      }

      return {
        provider: used,
        request,
        response: { raw: parsedAttempt.raw },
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
