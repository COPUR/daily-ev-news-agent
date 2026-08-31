import type { ArticleRecord } from "../domain/persistence.js";
import { env } from "../config/env.js";
import type { CitationReference, DailyPostGenerated } from "../types/domain.js";
import { llmGatewayService, type LlmGatewayProvider } from "./llmGateway/index.js";
import { logger } from "../utils/logger.js";

function buildCitationCatalog(articles: ArticleRecord[]): CitationReference[] {
  return articles.map((article, idx) => ({
    citation_id: `A${idx + 1}`,
    article_id: article.id,
    url: article.url,
    title: article.title,
  }));
}

function extractCitationIds(content: string): string[] {
  const matches = String(content || "").toUpperCase().match(/\[(A\d+)\]/g) ?? [];
  const normalized = matches.map((match) => match.replace(/[\[\]]/g, ""));
  return [...new Set(normalized)];
}

function ensureCitationCoverage(
  markdownInput: string,
  textInput: string,
  catalog: CitationReference[],
  language: "en" | "tr",
): { markdown: string; text: string } {
  const markdown = String(markdownInput || "").trim();
  const text = String(textInput || "").trim();

  const referenced = new Set([
    ...extractCitationIds(markdown),
    ...extractCitationIds(text),
  ]);
  const missing = catalog.filter((item) => !referenced.has(item.citation_id));

  if (!missing.length) {
    return { markdown, text };
  }

  const markdownHeading = language === "tr" ? "## Kaynak Eslestirme" : "## Source Mapping";
  const markdownLines = missing.map((item) => `- [${item.citation_id}] [${item.title}](${item.url})`);
  const textHeading = "Source Mapping";
  const textLines = missing.map((item) => `- [${item.citation_id}] ${item.title} (${item.url})`);

  return {
    markdown: `${markdown}\n\n${markdownHeading}\n${markdownLines.join("\n")}`,
    text: `${text}\n\n${textHeading}\n${textLines.join("\n")}`,
  };
}

function buildPrompt(articles: ArticleRecord[], catalog: CitationReference[], language: "en" | "tr"): string {
  const storyLines = articles
    .map((article, idx) => {
      const facts = article.extractedFacts ?? {};
      const citation = catalog[idx];
      return [
        `${idx + 1}. citation=[${citation.citation_id}]`,
        `title=${article.title}`,
        `url=${article.url}`,
        `summary=${article.summary ?? ""}`,
        `facts=${JSON.stringify(facts)}`,
      ].join("\n");
    })
    .join("\n\n");

  return [
    `Create ONE daily EV newsletter post in ${language}.`,
    "Focus: AV, Vehicle Software, BMS, Battery, SDV, EV.",
    `Editorial persona: ${String(env.EDITORIAL_PERSONA || "Concise, factual EV newsroom editor").replace(/\s+/g, " ").trim().slice(0, 500)}.`,
    "Output strict JSON object with keys: headline, content_markdown, content_text.",
    "Rules: concise, factual, cite source URLs and keep deterministic citation tokens [A1], [A2], ... exactly, no hallucinations.",
    `Keep content_markdown and content_text at or below ${env.DAILY_POST_MAX_CHARACTERS} characters each.`,
    "Every bullet/insight must include at least one citation token.",
    "Stories:",
    storyLines,
  ].join("\n");
}

function fallbackPost(
  articles: ArticleRecord[],
  catalog: CitationReference[],
  language: "en" | "tr",
  fallbackReason: "no_articles" | "provider_not_configured" | "invalid_model_response" | "provider_request_failed",
  requestedProvider: string,
): DailyPostGenerated {
  const headline = language === "tr" ? "Gunluk EV Bulteni" : "Daily EV Briefing";
  const bullets = catalog
    .slice(0, 7)
    .map((citation) => `- [${citation.citation_id}] ${citation.title} ([source](${citation.url}))`);
  const markdown = `# ${headline}\n\n${bullets.join("\n")}\n\n${language === "tr" ? "EV/SDV/Batarya icin onemi: stratejik teknoloji ve tedarik etkisi." : "Why it matters for EV/SDV/Battery: strategic impact across technology and supply chain."}`;
  const text = markdown.replace(/\[source\]\((.*?)\)/g, "$1");
  const covered = ensureCitationCoverage(markdown, text, catalog, language);

  return {
    headline,
    markdown: covered.markdown,
    text: covered.text,
    provider: "rule-based",
    promptSnapshot: {
      language,
      mode: "fallback",
      fallback_reason: fallbackReason,
      requested_provider: requestedProvider || "none",
      citation_catalog: catalog,
    },
    citationCatalog: catalog,
  };
}

function parseModelJson(content: string): { headline: string; content_markdown: string; content_text: string } | null {
  const raw = String(content ?? "");
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw.slice(start, end + 1));
    if (!parsed.headline || !parsed.content_markdown || !parsed.content_text) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export async function generateDailyPost(articles: ArticleRecord[], language: "en" | "tr"): Promise<DailyPostGenerated> {
  const catalog = buildCitationCatalog(articles);
  const configured = String(env.LLM_PROVIDER || "").trim().toLowerCase() || "none";
  if (!articles.length) {
    return fallbackPost([], [], language, "no_articles", configured);
  }

  const prompt = buildPrompt(articles, catalog, language);

  try {
    const provider = (["local", "openai", "xai", "ollama", "huggingface"].includes(configured)
      ? configured
      : null) as LlmGatewayProvider | null;

    if (provider) {
      const completion = await llmGatewayService.runPrompt({
        provider,
        prompt,
        timeoutMs: env.REQUEST_TIMEOUT_SECONDS * 1000,
        temperature: provider === "huggingface" ? env.HUGGINGFACE_TEMPERATURE : 0.2,
        maxTokens: 1400,
        ...(provider === "ollama" ? { format: "json" as const, thinking: false } : {}),
      });

      const parsed = parseModelJson(completion.content);
      if (parsed) {
        const covered = ensureCitationCoverage(parsed.content_markdown, parsed.content_text, catalog, language);
        return {
          headline: parsed.headline,
          markdown: covered.markdown,
          text: covered.text,
          provider: completion.provider,
          promptSnapshot: {
            language,
            prompt,
            citation_catalog: catalog,
            model: completion.model,
            endpoint_url: completion.endpointUrl,
            policy_audit: completion.policyAudit ?? null,
          },
          citationCatalog: catalog,
        };
      }
      logger.warn({ requestedProvider: configured, fallbackReason: "invalid_model_response" }, "daily_post_model_fallback");
      return fallbackPost(articles, catalog, language, "invalid_model_response", configured);
    }
    logger.warn({ requestedProvider: configured, fallbackReason: "provider_not_configured" }, "daily_post_model_fallback");
    return fallbackPost(articles, catalog, language, "provider_not_configured", configured);
  } catch (error) {
    logger.warn({
      requestedProvider: configured,
      fallbackReason: "provider_request_failed",
      errorType: error instanceof Error ? error.name : "unknown",
    }, "daily_post_model_fallback");
    return fallbackPost(articles, catalog, language, "provider_request_failed", configured);
  }
}
