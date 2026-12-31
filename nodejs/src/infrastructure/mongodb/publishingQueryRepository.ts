import { ArticleStatus } from "../../domain/persistence.js";
import type { PlatformOverviewStats, PublishingQueryPort } from "../../services/publishing/ports.js";
import { ArticleModel, DailyPostModel, PipelineRunModel, SourceModel } from "./models.js";

export class MongoPublishingQueryRepository implements PublishingQueryPort {
  async findLatestDailyPost(): Promise<Record<string, any> | null> {
    return DailyPostModel.findOne({}).sort({ postDate: -1 }).lean() as Promise<Record<string, any> | null>;
  }

  async findDailyPostByDate(postDate: string): Promise<Record<string, any> | null> {
    return DailyPostModel.findOne({ postDate }).lean() as Promise<Record<string, any> | null>;
  }

  async countPlatformOverview(): Promise<PlatformOverviewStats> {
    const [sources, articles, runs, duplicates] = await Promise.all([
      SourceModel.countDocuments(),
      ArticleModel.countDocuments(),
      PipelineRunModel.countDocuments(),
      ArticleModel.countDocuments({ status: ArticleStatus.duplicate }),
    ]);
    return { sources, articles, runs, duplicates };
  }
}
