import axios from "axios";
import { prisma } from "../db/client.js";
import { env } from "../config/env.js";
import { classifyTopic, extractFacts, extractFullTextFromUrl } from "./extraction.js";
import { parseJson, stringifyJson } from "../utils/json.js";
import { evaluate2026Signal, parseSourceSignalConfig } from "./taxonomy.js";

export async function enrichArticle(articleId: number): Promise<void> {
  const article = await prisma.article.findUnique({ where: { id: articleId } });
  if (!article) {
    return;
  }

  const source = await prisma.source.findUnique({ where: { id: article.sourceId } });
  const sourceConfig = source ? parseJson<Record<string, unknown>>(source.configJson, {}) : {};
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
  const factsWithRetrieval = {
    ...facts,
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

  await prisma.article.update({
    where: { id: article.id },
    data: {
      fullText,
      language,
      topic,
      extractedFactsJson: stringifyJson(factsWithRetrieval),
      entitiesJson: stringifyJson({ companies: facts.who || [] }),
      signalsJson: stringifyJson(signal.signalsJson),
      jargonScore: signal.jargonScore,
      trendPack: signal.trendPack,
      is2026Trend: signal.is2026Trend,
    },
  });

  if (env.SERPER_API_KEY) {
    await upsertRelatedLinks(article.id, article.title);
  }
}

async function upsertRelatedLinks(articleId: number, query: string): Promise<void> {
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

    await prisma.relatedLink.deleteMany({ where: { articleId } });
    for (const item of items) {
      await prisma.relatedLink.create({
        data: {
          articleId,
          url: String(item.link ?? ""),
          title: item.title ? String(item.title) : null,
          snippet: item.snippet ? String(item.snippet) : null,
          sourceEngine: "serper",
        },
      });
    }
  } catch {
    // Optional enrichment. Ignore failures.
  }
}
