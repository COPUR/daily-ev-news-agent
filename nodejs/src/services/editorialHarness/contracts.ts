import { z } from "zod";

export const EDITORIAL_RECOMMENDATION_TASK_ID = "editorial.recommendation.v1";
export const EDITORIAL_RECOMMENDATION_TASK_VERSION = 1;

export const editorialRecommendationSchema = z.object({
  decision: z.enum(["draft", "review", "skip"]),
  headline: z.string().trim().min(1).max(180),
  summary: z.string().trim().min(1).max(1_200),
  rationale: z.string().trim().min(1).max(800),
  evidenceQuotes: z.array(z.string().trim().min(6).max(320)).min(1).max(3),
  citedSourceUrls: z.array(z.string().url()).min(1).max(1),
  confidence: z.number().finite().min(0).max(1),
}).strict();

export type EditorialRecommendation = z.infer<typeof editorialRecommendationSchema>;

export type EditorialRecommendationInput = {
  articleId: string;
  pipelineRunId?: string | null;
  correlationId?: string | null;
  title: string;
  summary: string | null;
  url: string;
  topic: string;
  language: "en" | "tr";
};

export type EditorialRecommendationResult = {
  recommendation: EditorialRecommendation;
  taskId: typeof EDITORIAL_RECOMMENDATION_TASK_ID;
  taskVersion: typeof EDITORIAL_RECOMMENDATION_TASK_VERSION;
  sourceUrl: string;
  sourceInjectionSignals: string[];
  provider: string;
  model: string;
  durationMs: number;
  policyAudit: unknown;
};
