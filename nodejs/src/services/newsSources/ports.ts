import type { SortOrder, SourceType } from "../../domain/persistence.js";

export interface SourcesPageQuery {
  sourceType?: SourceType;
  limit: number;
  offset: number;
  sortBy: string;
  sortDir: SortOrder;
}

export interface SourcesHealthQuery {
  includeDisabled: boolean;
  sourceIds: string[];
  cutoff: Date;
  window: number;
}

export interface CreateSourceRecordInput {
  sourceType: SourceType;
  name: string;
  enabled: boolean;
  priority: number;
  pollingMinutes: number;
  tags: unknown[];
  config: Record<string, unknown>;
  auth: unknown;
}

export interface UpdateSourceRecordInput {
  sourceType: SourceType;
  name: string;
  enabled: boolean;
  priority: number;
  pollingMinutes: number;
  tags: unknown[];
  config: Record<string, unknown>;
  auth: unknown;
}

export interface NewsSourcesRepositoryPort {
  listSources(sourceType?: SourceType): Promise<Array<Record<string, any>>>;
  listSourcesPage(query: SourcesPageQuery): Promise<{ rows: Array<Record<string, any>>; total: number }>;
  listSourcesWithIngestionLogs(query: SourcesHealthQuery): Promise<{
    sources: Array<Record<string, any>>;
    logsBySourceId: Map<string, Array<Record<string, any>>>;
  }>;
  findSourceById(sourceId: string): Promise<Record<string, any> | null>;
  existsByName(name: string): Promise<boolean>;
  createSource(input: CreateSourceRecordInput): Promise<Record<string, any>>;
  updateSource(sourceId: string, input: UpdateSourceRecordInput): Promise<Record<string, any> | null>;
  listEnabledXSources(): Promise<Array<Record<string, any>>>;
  toggleSourceEnabled(sourceId: string, enabled: boolean): Promise<Record<string, any> | null>;
  deleteSource(sourceId: string): Promise<boolean>;
}
