import axios from "axios";
import OpenAI from "openai";
import type { Article } from "@prisma/client";
import { env } from "../config/env.js";
import { runHuggingFacePrompt } from "./huggingface.js";
import { localChatCompletion } from "./localLlm.js";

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

function truncateText(value: string, max = 3200): string {
  const text = String(value || "").trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max)}...`;
}

export function buildTurkishLocalLlmPrompt(args: {
  article: Pick<Article, "title" | "summary" | "fullText" | "url" | "extractedFactsJson" | "entitiesJson">;
}): string {
  const context = [
    `Baslik: ${String(args.article.title || "")}`,
    `URL: ${String(args.article.url || "")}`,
    `Ozet: ${String(args.article.summary || "")}`,
    `Icerik: ${truncateText(String(args.article.fullText || ""))}`,
    `Cikarilan_Faktlar_JSON: ${String(args.article.extractedFactsJson || "")}`,
    `Varliklar_JSON: ${String(args.article.entitiesJson || "")}`,
  ].join("\n");

  return [
    "Rewrite this article for a Turkish daily EV briefing in a playful and teaching in depth but professional tone.",
    "",
    "Output format:",
    "- A short Turkish headline",
    "- 4-7 bullet insights (each bullet must be grounded in the article context)",
    "- 'Neden önemli?' (why it matters) in 2-3 sentences",
    "- End with: Kaynak: <original URL>",
    "",
    "Constraints: No copying long phrases verbatim from the article. No invented numbers. Keep it concise.",
    "",
    `Original URL: ${String(args.article.url || "")}`,
    "",
    "Article context:",
    context,
  ].join("\n");
}

export function parseTurkishLocalLlmOutput(raw: string, fallbackTitle: string, articleUrl: string): ArticleVariantOutput | null {
  const text = String(raw || "").trim();
  if (!text) return null;

  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  let title = lines.find((line) => !line.startsWith("-")) || fallbackTitle;
  title = title.replace(/^#+\s*/, "").replace(/^[-*]\s*/, "").trim() || fallbackTitle;

  let summary = text
    .replace(/^#+\s*/, "")
    .trim()
    .replace(/Kaynak:\s*<original URL>/gi, `Kaynak: ${articleUrl}`);

  if (!/(^|\n)\s*Kaynak:\s*/i.test(summary)) {
    summary = `${summary}\n\nKaynak: ${articleUrl}`;
  }

  return { title, summary: summary.trim() };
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

async function callLocalLlm(prompt: string): Promise<string> {
  const completion = await localChatCompletion({
    endpointUrl: env.LOCAL_LLM_BASE_URL,
    model: env.LOCAL_LLM_MODEL,
    messages: [{ role: "user", content: prompt }],
    temperature: 0.6,
    maxTokens: 1200,
    timeoutMs: env.LOCAL_LLM_TIMEOUT_SECONDS * 1000,
  });
  return String(completion.content || "");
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

  const tryProvider = async (which: "local_llm" | "huggingface" | "openai" | "ollama"): Promise<{ used: string; raw: string }> => {
    if (which === "local_llm") return { used: "local_llm", raw: await callLocalLlm(localTurkishPrompt) };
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
  const chain: Array<"local_llm" | "huggingface" | "openai" | "ollama"> = [];
  const targetLanguage = String(args.targetLanguage || "").trim().toLowerCase();
  const localConfigured = Boolean(String(env.LOCAL_LLM_BASE_URL || "").trim());
  if (targetLanguage === "tr" && localConfigured) {
    chain.push("local_llm");
  }
  if (provider === "huggingface") {
    chain.push("huggingface");
    if (env.OPENAI_API_KEY) chain.push("openai");
  } else if (provider === "openai") {
    chain.push("openai");
  } else if (provider === "ollama") {
    chain.push("ollama");
  } else {
    // Keep local-first Turkish conversion usable even if LLM_PROVIDER is not configured.
    if (!chain.length) {
      if (env.OPENAI_API_KEY) chain.push("openai");
      else if (env.HUGGINGFACE_API_KEY) chain.push("huggingface");
      else if (String(env.OLLAMA_BASE_URL || "").trim()) chain.push("ollama");
    }
    if (!chain.length) {
      throw new ArticleVariantError("LLM_PROVIDER is not configured for article variants");
    }
  }

  for (const which of chain) {
    try {
      const { used, raw } = await tryProvider(which);
      if (used === "local_llm") {
        const parsed = parseTurkishLocalLlmOutput(raw, args.article.title, args.article.url);
        if (!parsed) {
          throw new ArticleVariantError("Local LLM Turkish conversion returned empty content");
        }
        return {
          provider: used,
          request,
          response: { raw },
          output: parsed,
        };
      }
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
