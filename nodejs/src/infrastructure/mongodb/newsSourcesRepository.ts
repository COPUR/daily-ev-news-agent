import mongoose from "mongoose";
import { SourceType } from "../../domain/persistence.js";
import type {
  CreateSourceRecordInput,
  NewsSourcesRepositoryPort,
  SourcesHealthQuery,
  SourcesPageQuery,
  UpdateSourceRecordInput,
} from "../../services/newsSources/ports.js";
import { PipelineLogModel, SourceModel } from "./models.js";

export class MongoNewsSourcesRepository implements NewsSourcesRepositoryPort {
  async listSources(sourceType?: SourceType): Promise<Array<Record<string, any>>> {
    const filter: Record<string, unknown> = {};
    if (sourceType) filter.sourceType = sourceType;
    return SourceModel.find(filter).sort({ priority: 1, _id: 1 }).lean() as Promise<Array<Record<string, any>>>;
  }

  async listSourcesPage(query: SourcesPageQuery): Promise<{ rows: Array<Record<string, any>>; total: number }> {
    const filter: Record<string, unknown> = {};
    if (query.sourceType) filter.sourceType = query.sourceType;
    const direction = query.sortDir === "asc" ? 1 : -1;
    const sort: Record<string, 1 | -1> = query.sortBy === "id"
      ? { _id: direction }
      : { [query.sortBy]: direction, _id: 1 };

    const [rows, total] = await Promise.all([
      SourceModel.find(filter).sort(sort).skip(query.offset).limit(query.limit).lean() as Promise<Array<Record<string, any>>>,
      SourceModel.countDocuments(filter),
    ]);
    return { rows, total };
  }

  async listSourcesWithIngestionLogs(query: SourcesHealthQuery): Promise<{
    sources: Array<Record<string, any>>;
    logsBySourceId: Map<string, Array<Record<string, any>>>;
  }> {
    const validIds = query.sourceIds.filter((id) => mongoose.isValidObjectId(id));
    const filter: Record<string, unknown> = {};
    if (!query.includeDisabled) filter.enabled = true;
    if (validIds.length) filter._id = { $in: validIds };

    const sources = await SourceModel.find(filter).sort({ priority: 1, _id: 1 }).lean() as Array<Record<string, any>>;
    const sourceIdList = sources.map((source) => source._id);
    const logsBySource = await PipelineLogModel.aggregate<{ _id: unknown; logs: Array<Record<string, any>> }>([
      { $match: { sourceId: { $in: sourceIdList }, step: "ingestion", ts: { $gte: query.cutoff } } },
      { $sort: { sourceId: 1, ts: -1 } },
      { $group: { _id: "$sourceId", logs: { $push: { runId: "$runId", ts: "$ts", level: "$level", message: "$message", payload: "$payload" } } } },
      { $project: { logs: { $slice: ["$logs", query.window] } } },
    ]);
    return {
      sources,
      logsBySourceId: new Map(logsBySource.map((item) => [String(item._id), item.logs])),
    };
  }

  async findSourceById(sourceId: string): Promise<Record<string, any> | null> {
    if (!mongoose.isValidObjectId(sourceId)) return null;
    return SourceModel.findById(sourceId).lean() as Promise<Record<string, any> | null>;
  }

  async existsByName(name: string): Promise<boolean> {
    return Boolean(await SourceModel.exists({ name }));
  }

  async createSource(input: CreateSourceRecordInput): Promise<Record<string, any>> {
    const created = await SourceModel.create(input);
    return created.toObject() as Record<string, any>;
  }

  async updateSource(sourceId: string, input: UpdateSourceRecordInput): Promise<Record<string, any> | null> {
    if (!mongoose.isValidObjectId(sourceId)) return null;
    return SourceModel.findOneAndUpdate(
      { _id: sourceId },
      { $set: input },
      { returnDocument: "after" },
    ).lean() as Promise<Record<string, any> | null>;
  }

  async listEnabledXSources(): Promise<Array<Record<string, any>>> {
    return SourceModel.find({ enabled: true, sourceType: SourceType.x })
      .sort({ priority: 1, _id: 1 })
      .lean() as Promise<Array<Record<string, any>>>;
  }

  async toggleSourceEnabled(sourceId: string, enabled: boolean): Promise<Record<string, any> | null> {
    if (!mongoose.isValidObjectId(sourceId)) return null;
    return SourceModel.findOneAndUpdate(
      { _id: sourceId },
      { $set: { enabled } },
      { returnDocument: "after" },
    ).lean() as Promise<Record<string, any> | null>;
  }

  async deleteSource(sourceId: string): Promise<boolean> {
    if (!mongoose.isValidObjectId(sourceId)) return false;
    await SourceModel.deleteOne({ _id: sourceId });
    return true;
  }
}
