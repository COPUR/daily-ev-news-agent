import axios from "axios";
import { ArticleModel, SourceModel } from "../infrastructure/mongodb/models.js";
import { env } from "../config/env.js";
import { classifyTopic, extractFacts, extractFullTextFromUrl } from "./extraction.js";
import { evaluate2026Signal, parseSourceSignalConfig } from "./taxonomy.js";
import { runConfiguredNewsAnalysis } from "./newsAnalysis.js";
import { logger } from "../utils/logger.js";

export async function enrichArticle(articleId: string): Promise<void> {
  const article = await ArticleModel.findById(articleId).lean() as Record<string, any> | null;
  if (!article) {
    return;
  }

  const source = await SourceModel.findById(article.sourceId).select({ config: 1 }).lean() as { config?: Record<string, unknown> } | null;
  const sourceConfig = source?.config ?? {};
  const jsRender = Boolean((sourceConfig as any).articleJsRender ?? (sourceConfig as any).jsRender ?? false);

  let fullText = article.fullText;
  let language = article.language;
  let retrievalBlocked = false;
  let retrievalBlockedReason: string | null = null;
  let resolvedUrl = article.url;

  if (!fullText) {
    const extracted = await extractFullTextFromUrl(article.url, { jsRender });
    fullText = extracted.text;
    if (extracted.language) {
      language = extracted.language;
    }
    retrievalBlocked = extracted.blocked;
    retrievalBlockedReason = extracted.blockedReason;
    resolvedUrl = extracted.finalUrl || article.url;
  }

  const topic = classifyTopic(article.title, article.summary, fullText);
  const facts = extractFacts(article.title, article.summary, fullText, article.url);
  const signalConfig = parseSourceSignalConfig(sourceConfig);
  const signal = evaluate2026Signal(
    {
      title: article.title,
      summary: article.summary,
      fullText,
      url: article.url,
    },
    signalConfig,
  );
  let aiAnalysis: Record<string, unknown> = {
    status: "disabled",
    advisory: true,
  };
  if (env.NEWS_ANALYSIS_AI_ENABLED && env.LLM_PROVIDER !== "none") {
    try {
      const result = await runConfiguredNewsAnalysis({
        title: String(article.title || ""),
        summary: article.summary ? String(article.summary) : null,
        fullText: fullText ? String(fullText) : null,
        url: String(article.url || ""),
        deterministicFacts: facts,
      });
      if (result) aiAnalysis = result;
    } catch (error) {
      aiAnalysis = {
        status: "failed",
        advisory: true,
        provider: env.LLM_PROVIDER,
        model: env.LLM_PROVIDER === "ollama" ? env.OLLAMA_MODEL : null,
      };
      logger.warn({
        event: "news_analysis_failed",
        articleId: String(article._id),
        provider: env.LLM_PROVIDER,
        model: env.LLM_PROVIDER === "ollama" ? env.OLLAMA_MODEL : null,
        errorType: error instanceof Error ? error.name : "UnknownError",
      }, "Advisory news analysis failed; deterministic enrichment continues");
    }
  }
  const factsWithRetrieval = {
    ...facts,
    ai_analysis: aiAnalysis,
    retrieval: {
      blocked: retrievalBlocked,
      reason: retrievalBlockedReason,
      resolved_url: resolvedUrl,
      js_render: jsRender,
      text_chars: fullText ? fullText.length : 0,
      fetched_at: new Date().toISOString(),
    },
    signal: {
      score: signal.signalScore,
      accepted: signal.accepted,
      skip_reason: signal.skipReason,
      jargon_score: signal.jargonScore,
      trend_pack: signal.trendPack,
      is_2026_trend: signal.is2026Trend,
      include_hits: signal.includeHits,
      exclude_hits: signal.excludeHits,
      jargon_hits: signal.jargonHits,
      pack_hits: signal.packHits.map((item) => ({
        pack_id: item.packId,
        label: item.label,
        group: item.groupLabel,
        match_count: item.matchCount,
      })),
    },
  };

  await ArticleModel.updateOne({ _id: article._id }, { $set: {
      fullText,
      language,
      topic,
      extractedFacts: factsWithRetrieval,
      entities: { companies: facts.who || [] },
      signals: signal.signals,
      jargonScore: signal.jargonScore,
      trendPack: signal.trendPack,
      is2026Trend: signal.is2026Trend,
    } },
  );

  if (env.SERPER_API_KEY) {
    await upsertRelatedLinks(String(article._id), article.title);
  }
}

async function upsertRelatedLinks(articleId: string, query: string): Promise<void> {
  try {
    const response = await axios.post(
      env.SERPER_ENDPOINT,
      { q: query, num: 5 },
      {
        timeout: env.REQUEST_TIMEOUT_SECONDS * 1000,
        headers: {
          "Content-Type": "application/json",
          "X-API-KEY": env.SERPER_API_KEY,
          "User-Agent": env.USER_AGENT,
        },
      },
    );

    const items = (response.data?.organic ?? []).slice(0, 5);

    await ArticleModel.updateOne({ _id: articleId }, { $set: { relatedLinks: items.map((item: any) => ({
      url: String(item.link ?? ""), title: item.title ? String(item.title) : null,
      snippet: item.snippet ? String(item.snippet) : null, sourceEngine: "serper",
    })) } });
  } catch {
    // Optional enrichment. Ignore failures.
  }
}
