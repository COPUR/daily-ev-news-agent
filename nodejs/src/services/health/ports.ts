export interface DatabasePingSnapshot {
  topology?: string;
  writablePrimary: boolean;
}

export interface HealthDatabaseStats {
  topology?: string;
  writablePrimary: boolean;
  sources: number;
  articles: number;
  runs: number;
}

export interface HealthNewsletterStoreStats {
  totalDocuments: number;
  hasLatestDocument: boolean;
  latestUpdatedAt: string | null;
}

export interface HealthReadinessPort {
  pingDatabase(): Promise<DatabasePingSnapshot>;
  getDatabaseStats(): Promise<HealthDatabaseStats>;
  getNewsletterStoreStats(): Promise<HealthNewsletterStoreStats>;
  listSourcesOverview(): Promise<Array<Record<string, any>>>;
  findLatestPipelineRun(): Promise<Record<string, any> | null>;
  listEnabledScrapeSources(): Promise<Array<{ _id: unknown; name: string }>>;
  listRecentIngestionLogs(sourceIds: unknown[], limit: number): Promise<Array<Record<string, any>>>;
  listRecentTurkishLogs(runId: string, limit: number): Promise<Array<Record<string, any>>>;
}
