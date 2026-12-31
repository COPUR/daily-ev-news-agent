import { z } from "zod";

export const ADVISORY_SEMANTIC_REVIEW_TASK_ID = "engineering.semantic_review.v1";
export const ADVISORY_SEMANTIC_REVIEW_TASK_VERSION = 1;

export const semanticReviewCategorySchema = z.enum([
  "semantic_duplication",
  "overengineering",
]);

export const semanticReviewSeveritySchema = z.enum([
  "info",
  "low",
  "medium",
]);

export const semanticReviewFindingSchema = z.object({
  category: semanticReviewCategorySchema,
  severity: semanticReviewSeveritySchema,
  filePath: z.string().trim().min(1).max(260),
  symbolOrArea: z.string().trim().min(1).max(160),
  summary: z.string().trim().min(1).max(400),
  rationale: z.string().trim().min(1).max(800),
  suggestedSimplification: z.string().trim().min(1).max(600),
  confidence: z.number().finite().min(0).max(1),
}).strict();

export const semanticReviewOutputSchema = z.object({
  summary: z.string().trim().min(1).max(1_000),
  findings: z.array(semanticReviewFindingSchema).max(20),
}).strict();

export type SemanticReviewCategory = z.infer<typeof semanticReviewCategorySchema>;
export type SemanticReviewSeverity = z.infer<typeof semanticReviewSeveritySchema>;
export type SemanticReviewFinding = z.infer<typeof semanticReviewFindingSchema>;
export type SemanticReviewOutput = z.infer<typeof semanticReviewOutputSchema>;

export type DeterministicCheckOutcome = {
  name: string;
  passed: boolean;
};

export type DeterministicChecksSummary = {
  passed: boolean;
  checks: DeterministicCheckOutcome[];
};

export type SemanticReviewFileScope = {
  filePath: string;
  diffOrContent: string;
};

export type AdvisorySemanticReviewInput = {
  reviewId: string;
  correlationId?: string | null;
  deterministicChecks: DeterministicChecksSummary;
  files: SemanticReviewFileScope[];
};

export type AdvisorySemanticReviewMode = "disabled" | "advisory";

export type AdvisorySemanticReviewStatus =
  | "completed"
  | "skipped_disabled"
  | "skipped_deterministic_failed"
  | "advisory_unavailable";

export type AdvisorySemanticReviewReport = {
  reviewId: string;
  taskId: typeof ADVISORY_SEMANTIC_REVIEW_TASK_ID;
  taskVersion: typeof ADVISORY_SEMANTIC_REVIEW_TASK_VERSION;
  status: AdvisorySemanticReviewStatus;
  advisory: true;
  blocking: false;
  inputSha256: string;
  idempotentReplay: boolean;
  summary: string;
  findings: SemanticReviewFinding[];
  reviewedFiles: string[];
  sourceInjectionSignals: string[];
  provider: string | null;
  model: string | null;
  durationMs: number;
  errorCode?: string;
  errorMessage?: string;
};
