import { SourceType } from "../../domain/persistence.js";
import type {
  DatabasePingSnapshot,
  HealthDatabaseStats,
  HealthNewsletterStoreStats,
  HealthReadinessPort,
} from "../../services/health/ports.js";
import { pingDatabase } from "./connection.js";
import {
  ArticleModel,
  NewsletterDocumentModel,
  PipelineLogModel,
  PipelineRunModel,
  SourceModel,
} from "./models.js";

export class MongoHealthReadinessRepository implements HealthReadinessPort {
  async pingDatabase(): Promise<DatabasePingSnapshot> {
    return pingDatabase();
  }

  async getDatabaseStats(): Promise<HealthDatabaseStats> {
    const [database, sources, articles, runs] = await Promise.all([
      pingDatabase(),
      SourceModel.countDocuments(),
      ArticleModel.countDocuments(),
      PipelineRunModel.countDocuments(),
    ]);
    return {
      sources,
      articles,
      runs,
      topology: database.topology,
      writablePrimary: database.writablePrimary,
    };
  }

  async getNewsletterStoreStats(): Promise<HealthNewsletterStoreStats> {
    const [total, latest] = await Promise.all([
      NewsletterDocumentModel.countDocuments(),
      NewsletterDocumentModel.findOne({}).sort({ updatedAt: -1 }).lean() as Promise<Record<string, any> | null>,
    ]);
    return {
      totalDocuments: total,
      hasLatestDocument: Boolean(latest),
      latestUpdatedAt: latest?.updatedAt?.toISOString?.() ?? null,
    };
  }

  async listSourcesOverview(): Promise<Array<Record<string, any>>> {
    return SourceModel.find({})
      .sort({ priority: 1, _id: 1 })
      .select({ sourceType: 1, enabled: 1, lastFetchedAt: 1, pollingMinutes: 1, name: 1 })
      .lean() as Promise<Array<Record<string, any>>>;
  }

  async findLatestPipelineRun(): Promise<Record<string, any> | null> {
    return PipelineRunModel.findOne({}).sort({ startedAt: -1 }).lean() as Promise<Record<string, any> | null>;
  }

  async listEnabledScrapeSources(): Promise<Array<{ _id: unknown; name: string }>> {
    return SourceModel.find({ enabled: true, sourceType: SourceType.scrape })
      .sort({ priority: 1, _id: 1 })
      .select({ _id: 1, name: 1 })
      .lean() as Promise<Array<{ _id: unknown; name: string }>>;
  }

  async listRecentIngestionLogs(sourceIds: unknown[], limit: number): Promise<Array<Record<string, any>>> {
    return PipelineLogModel.find({ step: "ingestion", sourceId: { $in: sourceIds } })
      .sort({ ts: -1 })
      .limit(limit)
      .lean() as Promise<Array<Record<string, any>>>;
  }

  async listRecentTurkishLogs(runId: string, limit: number): Promise<Array<Record<string, any>>> {
    return PipelineLogModel.find({ runId, step: "turkish_news" })
      .sort({ ts: -1 })
      .limit(limit)
      .lean() as Promise<Array<Record<string, any>>>;
  }
}
