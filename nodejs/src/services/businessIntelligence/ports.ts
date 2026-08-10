import type {
  BusinessNewsItem,
  BusinessNewsReadFilter,
  DailyBusinessBrief,
  PipelineBusinessReport,
} from "./types.js";

export interface BusinessIntelligenceReadPort {
  searchNews(filter: BusinessNewsReadFilter): Promise<{ items: BusinessNewsItem[]; total: number }>;
  getDailyBrief(input: { postDate: string | null; language: "en" | "tr" }): Promise<DailyBusinessBrief | null>;
  getPipelineReport(input: { runId: string | null; postDate: string | null }): Promise<PipelineBusinessReport | null>;
}
