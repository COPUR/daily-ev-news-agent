import mongoose from "mongoose";
import type {
  LocalLlmChatSessionsPageQuery,
  LocalLlmPromptRunsPageQuery,
  LocalLlmWorkspaceRepositoryPort,
} from "../../services/localLlmWorkspace/ports.js";
import { ArticleModel, LocalLlmChatSessionModel, LocalLlmPromptRunModel } from "./models.js";

export class MongoLocalLlmWorkspaceRepository implements LocalLlmWorkspaceRepositoryPort {
  async findArticleById(articleId: string): Promise<Record<string, any> | null> {
    if (!mongoose.isValidObjectId(articleId)) return null;
    return ArticleModel.findById(articleId).lean() as Promise<Record<string, any> | null>;
  }

  async createPromptRun(input: Record<string, unknown>): Promise<{ id: unknown; createdAt: unknown }> {
    const run = await LocalLlmPromptRunModel.create(input);
    return {
      id: run.get("id"),
      createdAt: run.get("createdAt"),
    };
  }

  async listPromptRunsPage(query: LocalLlmPromptRunsPageQuery): Promise<{
    rows: Array<Record<string, any>>;
    total: number;
  }> {
    const filter: Record<string, unknown> = { ownerId: query.ownerId };
    if (query.articleId && mongoose.isValidObjectId(query.articleId)) filter.articleId = query.articleId;
    if (query.status) filter.status = query.status;
    const direction = query.sortDir === "asc" ? 1 : -1;
    const sort: Record<string, 1 | -1> = query.sortBy === "durationMs"
      ? { durationMs: direction, createdAt: -1, id: 1 }
      : { [query.sortBy]: direction, id: 1 };

    const [rows, total] = await Promise.all([
      LocalLlmPromptRunModel.find(filter)
        .sort(sort)
        .skip(query.offset)
        .limit(query.limit)
        .select({ request: 0, response: 0, systemPrompt: 0, userPrompt: 0 })
        .lean() as Promise<Array<Record<string, any>>>,
      LocalLlmPromptRunModel.countDocuments(filter),
    ]);
    return { rows, total };
  }

  async findPromptRunById(runId: string, ownerId: string): Promise<Record<string, any> | null> {
    return LocalLlmPromptRunModel.findOne({ id: runId, ownerId }).lean() as Promise<Record<string, any> | null>;
  }

  async createChatSession(input: Record<string, unknown>): Promise<Record<string, any>> {
    const session = await LocalLlmChatSessionModel.create(input);
    return session.toObject() as Record<string, any>;
  }

  async listChatSessionsPage(query: LocalLlmChatSessionsPageQuery): Promise<{
    rows: Array<Record<string, any>>;
    total: number;
    messageCounts: Map<string, number>;
  }> {
    const filter: Record<string, unknown> = { ownerId: query.ownerId };
    if (query.articleId && mongoose.isValidObjectId(query.articleId)) filter.articleId = query.articleId;
    const direction = query.sortDir === "asc" ? 1 : -1;

    const [rows, total] = await Promise.all([
      LocalLlmChatSessionModel.find(filter)
        .sort({ [query.sortBy]: direction, id: 1 })
        .skip(query.offset)
        .limit(query.limit)
        .select({ articleContext: 0, systemPrompt: 0, messages: 0 })
        .lean() as Promise<Array<Record<string, any>>>,
      LocalLlmChatSessionModel.countDocuments(filter),
    ]);

    const counts = rows.length
      ? await LocalLlmChatSessionModel.aggregate<{ _id: string; count: number }>([
        { $match: { ownerId: query.ownerId, id: { $in: rows.map((row) => row.id) } } },
        { $project: { _id: "$id", count: { $size: "$messages" } } },
      ])
      : [];

    return {
      rows,
      total,
      messageCounts: new Map(counts.map((item) => [item._id, item.count])),
    };
  }

  async findChatSessionById(sessionId: string, ownerId: string): Promise<Record<string, any> | null> {
    return LocalLlmChatSessionModel.findOne({ id: sessionId, ownerId }).lean() as Promise<Record<string, any> | null>;
  }

  async appendChatMessage(
    sessionId: string,
    ownerId: string,
    message: Record<string, unknown>,
    maxStoredMessages: number,
  ): Promise<Record<string, any> | null> {
    return LocalLlmChatSessionModel.findOneAndUpdate(
      { id: sessionId, ownerId },
      { $push: { messages: { $each: [message], $slice: -maxStoredMessages } } },
      { returnDocument: "after" },
    ).lean() as Promise<Record<string, any> | null>;
  }
}
