import "dotenv/config";
import mongoose, { Types } from "mongoose";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import "../src/infrastructure/mongodb/connection.js";
import {
  ArticleModel,
  DailyPostModel,
  EventOutboxModel,
  RawItemModel,
  SourceModel,
} from "../src/infrastructure/mongodb/models.js";

const TEST_DATABASE = "daily_ev_news_agent_test_native";

function testMongoUri(): string {
  const source = process.env.MONGODB_URI
    || "mongodb://127.0.0.1:27017/daily_ev_news_agent?replicaSet=rs0&directConnection=true";
  return source.replace(/\/[^/?]+(\?|$)/, `/${TEST_DATABASE}$1`);
}

function containsStage(value: unknown, stage: string): boolean {
  if (!value || typeof value !== "object") return false;
  if ((value as Record<string, unknown>).stage === stage) return true;
  return Object.values(value as Record<string, unknown>).some((item) => {
    if (Array.isArray(item)) return item.some((entry) => containsStage(entry, stage));
    return containsStage(item, stage);
  });
}

describe.sequential("native MongoDB persistence", () => {
  beforeAll(async () => {
    await mongoose.connect(testMongoUri(), {
      serverSelectionTimeoutMS: 5_000,
      maxPoolSize: 5,
      minPoolSize: 0,
    });
    await Promise.all([
      SourceModel.syncIndexes(),
      RawItemModel.syncIndexes(),
      ArticleModel.syncIndexes(),
      DailyPostModel.syncIndexes(),
      EventOutboxModel.syncIndexes(),
    ]);
  }, 15_000);

  afterEach(async () => {
    await Promise.all([
      SourceModel.deleteMany({}),
      RawItemModel.deleteMany({}),
      ArticleModel.deleteMany({}),
      DailyPostModel.deleteMany({}),
      EventOutboxModel.deleteMany({}),
    ]);
  });

  afterAll(async () => {
    if (mongoose.connection.db?.databaseName === TEST_DATABASE) {
      await mongoose.connection.db.dropDatabase();
    }
    await mongoose.disconnect();
  });

  it("commits a reference-first content aggregate and joins only for its read view", async () => {
    const session = await mongoose.startSession();
    let sourceId = new Types.ObjectId();
    let rawItemId = new Types.ObjectId();
    let articleId = new Types.ObjectId();

    try {
      await session.withTransaction(async () => {
        const [source] = await SourceModel.create([{
          name: "Native Mongo test source",
          sourceType: "rss",
          enabled: true,
          priority: 10,
          config: { url: "https://example.com/feed.xml" },
        }], { session });
        sourceId = source._id;

        const [rawItem] = await RawItemModel.create([{
          sourceId,
          runId: "native-reference-test",
          externalId: "native-1",
          title: "Native references",
          url: "https://example.com/native-references",
          normalizedUrl: "https://example.com/native-references",
        }], { session });
        rawItemId = rawItem._id;

        const [article] = await ArticleModel.create([{
          sourceId,
          rawItemId,
          ingestionRunId: "native-reference-test",
          title: "Native references",
          url: "https://example.com/native-references",
          normalizedUrl: "https://example.com/native-references",
          status: "selected",
          topic: "OTHER",
          publishedAt: new Date("2026-08-05T08:00:00.000Z"),
        }], { session });
        articleId = article._id;

        await DailyPostModel.create([{
          postDate: "2026-08-05",
          headline: "Native Mongo test",
          contentMarkdown: "# Native Mongo test",
          contentText: "Native Mongo test",
          generatedBy: "mongodb-native-integration-test",
          items: [{ articleId, position: 0, rationale: "top ranked" }],
        }], { session });

        await EventOutboxModel.create([{
          eventId: "native-event-1",
          idempotencyKey: "native-event-1",
          topic: "article.selected",
          key: articleId.toHexString(),
          aggregateId: articleId.toHexString(),
          correlationId: "native-reference-test",
          version: 1,
          offset: 1,
          occurredAt: new Date("2026-08-05T08:00:00.000Z"),
          publishedAt: new Date("2026-08-05T08:00:00.000Z"),
          payload: { articleId },
          status: "pending",
          maxAttempts: 5,
          nextAttemptAt: new Date("2026-08-05T08:00:00.000Z"),
        }], { session });
      });
    } finally {
      await session.endSession();
    }

    const [view] = await ArticleModel.aggregate([
      { $match: { _id: articleId } },
      { $lookup: { from: "sources", localField: "sourceId", foreignField: "_id", as: "source" } },
      { $unwind: "$source" },
      { $project: { title: 1, sourceName: "$source.name", sourceId: 1, rawItemId: 1 } },
    ]);

    expect(view.sourceName).toBe("Native Mongo test source");
    expect(view.sourceId).toEqual(sourceId);
    expect(view.rawItemId).toEqual(rawItemId);
    expect(await SourceModel.countDocuments({ name: "Native Mongo test source" })).toBe(1);
    expect(await DailyPostModel.countDocuments({ "items.articleId": articleId })).toBe(1);
    expect(await EventOutboxModel.countDocuments({ aggregateId: articleId.toHexString() })).toBe(1);
  });

  it("rolls back cross-collection writes when an invariant fails", async () => {
    const session = await mongoose.startSession();
    try {
      await expect(session.withTransaction(async () => {
        await SourceModel.create([{
          name: "Rolled back source",
          sourceType: "rss",
          enabled: true,
          priority: 10,
          config: {},
        }], { session });
        throw new Error("forced invariant failure");
      })).rejects.toThrow("forced invariant failure");
    } finally {
      await session.endSession();
    }

    expect(await SourceModel.countDocuments({ name: "Rolled back source" })).toBe(0);
  });

  it("uses the compound article feed index for native filtered pagination", async () => {
    const source = await SourceModel.create({
      name: "Query plan source",
      sourceType: "rss",
      enabled: true,
      priority: 10,
      config: {},
    });
    await ArticleModel.create({
      sourceId: source._id,
      title: "Indexed article",
      url: "https://example.com/indexed",
      normalizedUrl: "https://example.com/indexed",
      status: "selected",
      topic: "OTHER",
      publishedAt: new Date("2026-08-05T09:00:00.000Z"),
    });

    expect(mongoose.get("sanitizeFilter")).toBe(false);
    expect(await ArticleModel.countDocuments({
      publishedAt: { $lt: new Date("2026-08-05T10:00:00.000Z") },
    })).toBe(1);

    const explanation = await ArticleModel.collection
      .find({ status: "selected" })
      .sort({ publishedAt: -1, _id: -1 })
      .hint("status_1_publishedAt_-1__id_-1")
      .limit(20)
      .explain("executionStats");

    expect(containsStage(explanation.queryPlanner?.winningPlan, "IXSCAN")).toBe(true);
    expect(explanation.executionStats?.totalDocsExamined).toBeLessThanOrEqual(1);
  });
});
