import type { SortOrder } from "../../domain/persistence.js";

export interface LocalLlmPromptRunsPageQuery {
  ownerId: string;
  articleId?: string;
  status?: string;
  limit: number;
  offset: number;
  sortBy: string;
  sortDir: SortOrder;
}

export interface LocalLlmChatSessionsPageQuery {
  ownerId: string;
  articleId?: string;
  limit: number;
  offset: number;
  sortBy: string;
  sortDir: SortOrder;
}

export interface LocalLlmWorkspaceRepositoryPort {
  findArticleById(articleId: string): Promise<Record<string, any> | null>;
  createPromptRun(input: Record<string, unknown>): Promise<{ id: unknown; createdAt: unknown }>;
  listPromptRunsPage(query: LocalLlmPromptRunsPageQuery): Promise<{
    rows: Array<Record<string, any>>;
    total: number;
  }>;
  findPromptRunById(runId: string, ownerId: string): Promise<Record<string, any> | null>;
  createChatSession(input: Record<string, unknown>): Promise<Record<string, any>>;
  listChatSessionsPage(query: LocalLlmChatSessionsPageQuery): Promise<{
    rows: Array<Record<string, any>>;
    total: number;
    messageCounts: Map<string, number>;
  }>;
  findChatSessionById(sessionId: string, ownerId: string): Promise<Record<string, any> | null>;
  appendChatMessage(
    sessionId: string,
    ownerId: string,
    message: Record<string, unknown>,
    maxStoredMessages: number,
  ): Promise<Record<string, any> | null>;
}
