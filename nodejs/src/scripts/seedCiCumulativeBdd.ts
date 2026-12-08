import crypto from "node:crypto";
import {
  ArticleStatus,
  RunStatus,
  RunTrigger,
  SourceType,
  Topic,
} from "../domain/persistence.js";
import { connectToDatabase, disconnectFromDatabase } from "../infrastructure/mongodb/connection.js";
import {
  ArticleModel,
  ChannelConfigModel,
  DailyPostModel,
  DedupClusterModel,
  DedupRunModel,
  PipelineLogModel,
  PipelineRunModel,
  RawItemModel,
  SourceModel,
} from "../infrastructure/mongodb/models.js";
import { NewsletterStore } from "../services/newsletterStore.js";
import { canonicalDomain, normalizeUrl } from "../utils/url.js";

/**
 * Seeds deterministic EV news, dedup cluster, newsletter, and dry-run channel fixtures
 * for CI cumulative BDD verification (@mvp and @mvp2).
 */
async function main() {
  await connectToDatabase();

  const source = await SourceModel.findOneAndUpdate(
    { name: "Electrek RSS" },
    {
      $set: {
        sourceType: SourceType.rss,
        enabled: true,
        priority: 5,
        pollingMinutes: 60,
        tags: ["ev", "rss", "ci-cumulative-bdd"],
        config: { url: "https://electrek.co/feed/" },
        auth: null,
      },
    },
    { upsert: true, returnDocument: "after", setDefaultsOnInsert: true },
  ).lean();

  const sourceId = String(source!._id);
  const runId = "ci_bdd_seed_run_1";
  const postDate = new Date().toISOString().slice(0, 10);
  const now = new Date();

  const existingArticles = await ArticleModel.countDocuments({});
  const articleDocs: Array<{ _id: any; title: string; url: string; summary: string; normalizedUrl: string }> = [];

  if (existingArticles === 0) {
    const topics = Object.values(Topic);
    for (let index = 0; index < 12; index += 1) {
      const topic = topics[index % topics.length];
      const isDuplicate = index >= 10;
      const url = `https://example.com/ev/2026/story-${index}?ref=ci`;
      const normalizedUrl = normalizeUrl(url);
      const summary = index === 1
        ? "Battery production capacity expanded across major EV assembly hubs with verified range gains, lower thermal degradation, fast-charging corridor deployment, and regional supply-chain resilience metrics published for fleet operators and passenger EV buyers across European and Asian corridors this quarter.".repeat(2)
        : `EV sector milestone ${index}: verified battery and charging update for ${topic}.`;
      const title = `EV Sector Milestone ${index}: ${topic} expansion`;
      const publishedAt = new Date(now.getTime() - index * 30 * 60_000);

      const rawItem = await RawItemModel.create({
        sourceId,
        runId,
        externalId: `${runId}_item_${index}`,
        title,
        url,
        normalizedUrl,
        publishedAt,
        author: "CI Fixture Desk",
        summary,
        rawPayload: { ciSeed: true, index },
      });

      const article = await ArticleModel.create({
        sourceId,
        rawItemId: rawItem._id,
        ingestionRunId: runId,
        title,
        url,
        normalizedUrl,
        canonicalDomain: canonicalDomain(normalizedUrl),
        publishedAt,
        author: "CI Fixture Desk",
        summary,
        fullText: `${summary} Full technical report for story ${index}.`,
        language: "en",
        topic,
        status: isDuplicate ? ArticleStatus.duplicate : ArticleStatus.new,
        tags: ["ev", "ci-seed"],
        signals: { engagementScore: 100 - index * 5 },
        extractedFacts: { ciSeed: true, index },
      });

      articleDocs.push({
        _id: article._id,
        title,
        url,
        summary,
        normalizedUrl,
      });
    }

    const primary = articleDocs[0];
    const memberIds = [articleDocs[0]._id, articleDocs[10]._id, articleDocs[11]._id];
    const cluster = await DedupClusterModel.create({
      runId: "ci_bdd_dedup_1",
      primaryArticleId: primary._id,
      memberArticleIds: memberIds,
      methodSummary: "url_and_title_similarity",
      createdAt: now,
    });

    await ArticleModel.updateMany(
      { _id: { $in: memberIds } },
      { $set: { clusterId: cluster._id } },
    );

    await DedupRunModel.create({
      runId: "ci_bdd_dedup_1",
      status: "success",
      trigger: "pipeline",
      days: 7,
      cutoffAt: new Date(now.getTime() - 7 * 86_400_000),
      startedAt: new Date(now.getTime() - 5_000),
      finishedAt: now,
      candidateCount: 12,
      clusterCount: 1,
      duplicatesCount: 2,
      error: null,
      candidates: [],
      clusters: [
        {
          clusterIndex: 0,
          primaryArticleId: primary._id,
          memberArticleIds: memberIds,
          methodSummary: "url_and_title_similarity",
        },
      ],
      events: [],
    });

    await PipelineRunModel.create({
      _id: runId,
      trigger: RunTrigger.manual,
      status: RunStatus.success,
      startedAt: new Date(now.getTime() - 10_000),
      finishedAt: now,
      durationMs: 10_000,
      itemsIngested: 12,
      itemsNormalized: 12,
      duplicatesCount: 2,
      errorsCount: 0,
      selectedCount: 8,
      correlationId: runId,
      summary: { ciSeed: true },
    });

    await PipelineLogModel.insertMany([
      {
        runId,
        level: "info",
        step: "ingestion",
        sourceId,
        message: "CI cumulative BDD seed ingestion completed.",
        payload: { articleCount: 12 },
      },
      {
        runId,
        level: "info",
        step: "dedup",
        sourceId: null,
        message: "CI cumulative BDD seed dedup completed.",
        payload: { duplicateCount: 2 },
      },
    ]);

    const selected = articleDocs.slice(0, 8);
    const dailyPost = await DailyPostModel.findOneAndUpdate(
      { postDate },
      {
        $setOnInsert: {
          postDate,
          headline: "Daily EV News — Cumulative CI Edition",
          contentMarkdown: selected.map((item, idx) => `- [A${idx + 1}] ${item.title}`).join("\n"),
          contentText: selected.map((item, idx) => `[A${idx + 1}] ${item.title}`).join("\n"),
          generatedBy: "ci-seed",
          metadata: { ciSeed: true },
          items: selected.map((item, position) => ({
            articleId: item._id,
            position,
            rationale: "CI cumulative BDD fixture",
          })),
        },
      },
      { upsert: true, returnDocument: "after", setDefaultsOnInsert: true },
    );

    const store = new NewsletterStore();
    await store.upsertPipelineDraft({
      runId,
      postDate,
      dailyPostId: String(dailyPost._id),
      outputLanguage: "en",
      headline: "Daily EV News — Cumulative CI Edition",
      contentMarkdown: selected.map((item, idx) => `- [A${idx + 1}] ${item.title}`).join("\n"),
      contentText: selected.map((item, idx) => `[A${idx + 1}] ${item.title}`).join("\n"),
      selectedNews: selected.map((item, idx) => ({
        article_id: String(item._id),
        citation_id: `A${idx + 1}`,
        title: item.title,
        url: item.url,
        summary: item.summary,
        topic: "battery",
        score: 100 - idx,
      })),
      citationCatalog: selected.map((item, idx) => ({
        citation_id: `A${idx + 1}`,
        article_id: String(item._id),
        url: item.url,
        title: item.title,
      })),
    });
  }

  for (const platform of ["x", "youtube", "tiktok", "instagram"]) {
    await ChannelConfigModel.findOneAndUpdate(
      { _id: platform },
      {
        $setOnInsert: {
          _id: platform,
          mode: "dry-run",
          version: 0,
          updatedBy: "ci-seed",
          updatedAt: now,
        },
      },
      { upsert: true, setDefaultsOnInsert: true },
    );
  }

  process.stdout.write(`${JSON.stringify({ ok: true, seedId: crypto.randomUUID(), existingArticles })}\n`);
  await disconnectFromDatabase();
}

main().catch(async (error) => {
  process.stderr.write(`seedCiCumulativeBdd failed: ${error instanceof Error ? error.message : String(error)}\n`);
  await disconnectFromDatabase().catch(() => undefined);
  process.exitCode = 1;
});
