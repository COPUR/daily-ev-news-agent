import type { BusinessIntelligenceReadPort } from "../../services/businessIntelligence/ports.js";
import type {
  BusinessNewsItem,
  BusinessNewsReadFilter,
  BusinessNewsStatus,
  BusinessNewsTopic,
  DailyBusinessBrief,
  IngestionSourceReport,
  PipelineBusinessReport,
} from "../../services/businessIntelligence/types.js";
import { ObjectId, type Db, type Document } from "mongodb";

const ARTICLE_PROJECTION = {
  _id: 1,
  sourceId: 1,
  title: 1,
  url: 1,
  summary: 1,
  publishedAt: 1,
  language: 1,
  tags: 1,
  topic: 1,
  status: 1,
  relevanceScore: 1,
  jargonScore: 1,
  trendPack: 1,
  is2026Trend: 1,
} as const;

function escapedRegex(value: string): RegExp {
  return new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
}

function isoDate(value: unknown): string | null {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) return null;
  return value.toISOString();
}

function finiteNumber(value: unknown, fallback = 0): number {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function optionalNumber(value: unknown): number | null {
  if (value == null) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function mongoObjectIds(values: string[]): ObjectId[] {
  return values.filter((value) => ObjectId.isValid(value)).map((value) => new ObjectId(value));
}

function articleRowsToItems(
  rows: Array<Record<string, any>>,
  sourceNames: Map<string, string>,
): BusinessNewsItem[] {
  return rows.map((row) => {
    const sourceId = String(row.sourceId ?? "");
    return {
      id: String(row._id),
      title: String(row.title ?? ""),
      url: String(row.url ?? ""),
      summary: String(row.summary ?? ""),
      source: { id: sourceId, name: sourceNames.get(sourceId) || "Unknown source" },
      publishedAt: isoDate(row.publishedAt),
      language: String(row.language ?? "en"),
      topic: String(row.topic ?? "OTHER") as BusinessNewsTopic,
      status: String(row.status ?? "new") as BusinessNewsStatus,
      relevanceScore: optionalNumber(row.relevanceScore),
      jargonScore: optionalNumber(row.jargonScore),
      trendPack: row.trendPack == null ? null : String(row.trendPack),
      is2026Trend: Boolean(row.is2026Trend),
      tags: Array.isArray(row.tags) ? row.tags.map(String) : [],
    };
  });
}

async function sourceNameMap(db: Db, rows: Array<Record<string, any>>): Promise<Map<string, string>> {
  const ids = [...new Set(rows.map((row) => String(row.sourceId ?? "")).filter(Boolean))];
  if (!ids.length) return new Map();
  const sources = await db.collection<Document>("sources")
    .find({ _id: { $in: mongoObjectIds(ids) } }, { projection: { _id: 1, name: 1 } })
    .toArray();
  return new Map(sources.map((source) => [String(source._id), String(source.name ?? "Unknown source")]));
}

function sourceReport(value: unknown): IngestionSourceReport {
  const source = asRecord(value);
  return {
    sourceId: String(source.sourceId ?? ""),
    sourceName: String(source.sourceName ?? ""),
    fetched: Math.max(0, finiteNumber(source.fetched)),
    ingested: Math.max(0, finiteNumber(source.ingested)),
    signalAcceptedCount: Math.max(0, finiteNumber(source.signalAcceptedCount)),
    signalRejectedCount: Math.max(0, finiteNumber(source.signalRejectedCount)),
    warningsCount: Array.isArray(source.warnings) ? source.warnings.length : Math.max(0, finiteNumber(source.warningsCount)),
    errorsCount: Array.isArray(source.errors) ? source.errors.length : Math.max(0, finiteNumber(source.errorsCount)),
    skipped: Boolean(source.skipped),
    skipReason: source.skipReason == null ? null : String(source.skipReason),
    outcome: source.outcome == null ? null : String(source.outcome),
  };
}

export class MongoBusinessIntelligenceReadRepository implements BusinessIntelligenceReadPort {
  constructor(private readonly db: Db) {}

  async searchNews(filter: BusinessNewsReadFilter): Promise<{ items: BusinessNewsItem[]; total: number }> {
    const query: Record<string, unknown> = {
      publishedAt: { $gte: filter.publishedFrom, $lt: filter.publishedToExclusive },
    };
    if (filter.query) {
      const regex = escapedRegex(filter.query);
      query.$or = [{ title: regex }, { summary: regex }, { canonicalDomain: regex }];
    }
    if (filter.topic) query.topic = filter.topic;
    if (filter.trendPack) query.trendPack = filter.trendPack;
    if (filter.is2026Trend != null) query.is2026Trend = filter.is2026Trend;
    if (filter.status) query.status = filter.status;
    if (!filter.includeDuplicates && !filter.status) query.status = { $ne: "duplicate" };
    if (filter.minJargonScore != null) query.jargonScore = { $gte: filter.minJargonScore };

    const articles = this.db.collection<Document>("articles");
    const [rows, total] = await Promise.all([
      articles.find(query, { projection: ARTICLE_PROJECTION }).sort({ publishedAt: -1, _id: -1 })
        .skip(filter.offset).limit(filter.limit).toArray(),
      articles.countDocuments(query),
    ]);
    const names = await sourceNameMap(this.db, rows);
    return { items: articleRowsToItems(rows, names), total };
  }

  async getDailyBrief(input: { postDate: string | null; language: "en" | "tr" }): Promise<DailyBusinessBrief | null> {
    const post = await this.db.collection<Document>("daily_posts").findOne(
      input.postDate ? { postDate: input.postDate } : {},
      {
        projection: {
          _id: 1,
          postDate: 1,
          headline: 1,
          contentText: 1,
          generatedBy: 1,
          items: 1,
          createdAt: 1,
        },
        sort: input.postDate ? undefined : { postDate: -1 },
      },
    );
    if (!post) return null;

    const orderedItems = [...(Array.isArray(post.items) ? post.items : [])]
      .sort((left, right) => finiteNumber(left.position) - finiteNumber(right.position));
    const articleIds = orderedItems.map((item) => String(item.articleId ?? "")).filter(Boolean);
    const [articleRows, newsletterRow] = await Promise.all([
      this.db.collection<Document>("articles")
        .find({ _id: { $in: mongoObjectIds(articleIds) } }, { projection: ARTICLE_PROJECTION })
        .toArray(),
      this.db.collection<Document>("newsletter_documents").findOne(
        { dailyPostId: post._id },
        {
          projection: {
            status: 1,
            pipelineRunId: 1,
            "document.newsletter.news_collections.language_variants": 1,
          },
        },
      ),
    ]);

    const rowById = new Map(articleRows.map((row) => [String(row._id), row]));
    const orderedRows = articleIds.map((id) => rowById.get(id)).filter(Boolean) as Array<Record<string, any>>;
    const names = await sourceNameMap(this.db, orderedRows);

    const document = asRecord(newsletterRow?.document);
    const newsletter = asRecord(document.newsletter);
    const collections = Array.isArray(newsletter.news_collections) ? newsletter.news_collections : [];
    let languageVariant: Record<string, unknown> | null = null;
    for (const collectionValue of collections) {
      const collection = asRecord(collectionValue);
      const variants = Array.isArray(collection.language_variants) ? collection.language_variants : [];
      const match = variants.map(asRecord).find((variant) => String(variant.language ?? "").toLowerCase() === input.language);
      if (match) {
        languageVariant = match;
        break;
      }
    }

    return {
      id: String(post._id),
      postDate: String(post.postDate ?? ""),
      language: input.language,
      headline: String(languageVariant?.headline ?? post.headline ?? ""),
      contentText: String(languageVariant?.content_text ?? post.contentText ?? ""),
      status: String(newsletterRow?.status ?? "generated"),
      generatedBy: String(post.generatedBy ?? "unknown"),
      createdAt: isoDate(post.createdAt),
      pipelineRunId: newsletterRow?.pipelineRunId == null ? null : String(newsletterRow.pipelineRunId),
      articles: articleRowsToItems(orderedRows, names),
    };
  }

  async getPipelineReport(input: { runId: string | null; postDate: string | null }): Promise<PipelineBusinessReport | null> {
    let query: Record<string, unknown>;
    if (input.runId) {
      query = { _id: input.runId };
    } else if (input.postDate) {
      const from = new Date(`${input.postDate}T00:00:00.000Z`);
      const to = new Date(from.getTime() + 86_400_000);
      query = { startedAt: { $gte: from, $lt: to } };
    } else {
      query = {};
    }

    const row = await this.db.collection<Document>("pipeline_runs").findOne(query, {
      projection: {
        _id: 1,
        trigger: 1,
        status: 1,
        startedAt: 1,
        finishedAt: 1,
        durationMs: 1,
        itemsIngested: 1,
        itemsNormalized: 1,
        duplicatesCount: 1,
        selectedCount: 1,
        errorsCount: 1,
        correlationId: 1,
        traceId: 1,
        "summary.sources": 1,
      },
      sort: input.runId ? undefined : { startedAt: -1 },
    });
    if (!row) return null;

    const summary = asRecord(row.summary);
    const sources = (Array.isArray(summary.sources) ? summary.sources : []).map(sourceReport);
    return {
      runId: String(row._id),
      trigger: String(row.trigger ?? ""),
      status: String(row.status ?? ""),
      startedAt: isoDate(row.startedAt),
      finishedAt: isoDate(row.finishedAt),
      durationMs: optionalNumber(row.durationMs),
      correlationId: row.correlationId == null ? null : String(row.correlationId),
      traceId: row.traceId == null ? null : String(row.traceId),
      counts: {
        itemsIngested: Math.max(0, finiteNumber(row.itemsIngested)),
        itemsNormalized: Math.max(0, finiteNumber(row.itemsNormalized)),
        duplicates: Math.max(0, finiteNumber(row.duplicatesCount)),
        selected: Math.max(0, finiteNumber(row.selectedCount)),
        errors: Math.max(0, finiteNumber(row.errorsCount)),
        signalAccepted: sources.reduce((sum, source) => sum + source.signalAcceptedCount, 0),
        signalRejected: sources.reduce((sum, source) => sum + source.signalRejectedCount, 0),
      },
      sources,
    };
  }
}
