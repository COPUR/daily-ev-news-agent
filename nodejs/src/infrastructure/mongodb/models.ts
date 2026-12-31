import crypto from "node:crypto";
import mongoose, { Schema } from "mongoose";
import {
  AiHarnessRunStatus,
  AiHarnessStepStatus,
  ArticleStatus,
  NewsletterDocStatus,
  RunStatus,
  RunTrigger,
  SourceType,
  Topic,
} from "../../domain/persistence.js";

const baseOptions: Record<string, unknown> = {
  versionKey: false,
  strict: "throw" as const,
  minimize: false,
};

const SourceSchema = new Schema(
  {
    sourceType: { type: String, enum: Object.values(SourceType), required: true },
    name: { type: String, required: true, unique: true, trim: true },
    enabled: { type: Boolean, default: true },
    priority: { type: Number, default: 100 },
    pollingMinutes: { type: Number, default: 1440, min: 0 },
    tags: { type: [String], default: [] },
    config: { type: Schema.Types.Mixed, default: {} },
    auth: { type: Schema.Types.Mixed, default: null },
    lastFetchedAt: { type: Date, default: null },
    lastAttemptAt: { type: Date, default: null },
    nextAttemptAt: { type: Date, default: null },
    consecutiveFailures: { type: Number, default: 0, min: 0 },
    lastAttemptOutcome: { type: String, enum: ["success", "failed", "skipped", "blocked"], default: null },
    lastAttemptError: { type: String, default: null },
  },
  { ...baseOptions, collection: "sources", timestamps: true },
);
SourceSchema.index({ enabled: 1, priority: 1, _id: 1 });
SourceSchema.index({ sourceType: 1, enabled: 1, priority: 1 });
SourceSchema.index({ enabled: 1, nextAttemptAt: 1, priority: 1 });

const RawItemSchema = new Schema(
  {
    sourceId: { type: Schema.Types.ObjectId, ref: "Source", required: true },
    runId: { type: String, required: true },
    externalId: { type: String, default: null },
    title: { type: String, required: true },
    url: { type: String, required: true },
    normalizedUrl: { type: String, required: true },
    publishedAt: { type: Date, default: null },
    author: { type: String, default: null },
    summary: { type: String, default: null },
    rawPayload: { type: Schema.Types.Mixed, default: null },
    fetchedAt: { type: Date, default: Date.now },
  },
  { ...baseOptions, collection: "raw_items" },
);
RawItemSchema.index({ runId: 1, _id: 1 });
RawItemSchema.index({ sourceId: 1, publishedAt: -1 });
RawItemSchema.index({ normalizedUrl: 1 });
RawItemSchema.index(
  { sourceId: 1, externalId: 1 },
  { unique: true, partialFilterExpression: { externalId: { $type: "string" } } },
);

const RelatedLinkSchema = new Schema(
  {
    id: { type: String, default: () => crypto.randomUUID() },
    url: { type: String, required: true },
    title: { type: String, default: null },
    snippet: { type: String, default: null },
    sourceEngine: { type: String, default: "serper" },
    createdAt: { type: Date, default: Date.now },
  },
  { _id: false, versionKey: false, strict: "throw" },
);

const ArticleVariantSchema = new Schema(
  {
    id: { type: String, default: () => crypto.randomUUID() },
    sourceLanguage: { type: String, default: "en" },
    language: { type: String, required: true },
    tone: { type: String, default: null },
    contextLevel: { type: String, default: null },
    title: { type: String, required: true },
    summary: { type: String, default: null },
    fullText: { type: String, default: null },
    provider: { type: String, required: true },
    request: { type: Schema.Types.Mixed, default: null },
    response: { type: Schema.Types.Mixed, default: null },
    createdAt: { type: Date, default: Date.now },
    updatedAt: { type: Date, default: Date.now },
  },
  { _id: false, versionKey: false, strict: "throw" },
);

const ArticleSchema = new Schema(
  {
    sourceId: { type: Schema.Types.ObjectId, ref: "Source", required: true },
    rawItemId: { type: Schema.Types.ObjectId, ref: "RawItem", default: null },
    ingestionRunId: { type: String, default: null },
    title: { type: String, required: true },
    url: { type: String, required: true },
    normalizedUrl: { type: String, required: true },
    canonicalDomain: { type: String, default: null },
    publishedAt: { type: Date, default: null },
    author: { type: String, default: null },
    summary: { type: String, default: null },
    fullText: { type: String, default: null },
    language: { type: String, default: "en" },
    tags: { type: [String], default: [] },
    entities: { type: Schema.Types.Mixed, default: null },
    topic: { type: String, enum: Object.values(Topic), default: Topic.OTHER },
    sentiment: { type: Number, default: null },
    simhashValue: { type: String, default: null },
    contentFingerprint: { type: String, default: null },
    embedding: { type: [Number], default: null },
    status: { type: String, enum: Object.values(ArticleStatus), default: ArticleStatus.new },
    clusterId: { type: Schema.Types.ObjectId, ref: "DedupCluster", default: null },
    relevanceScore: { type: Number, default: null },
    signals: { type: Schema.Types.Mixed, default: null },
    jargonScore: { type: Number, default: null },
    trendPack: { type: String, default: null },
    is2026Trend: { type: Boolean, default: false },
    extractedFacts: { type: Schema.Types.Mixed, default: null },
    relatedLinks: { type: [RelatedLinkSchema], default: [] },
    variants: { type: [ArticleVariantSchema], default: [] },
  },
  { ...baseOptions, collection: "articles", timestamps: true },
);
ArticleSchema.index({ rawItemId: 1 }, { unique: true, sparse: true });
ArticleSchema.index({ ingestionRunId: 1, status: 1, _id: 1 }, { sparse: true });
ArticleSchema.index({ publishedAt: -1, topic: 1, _id: -1 });
ArticleSchema.index({ status: 1, publishedAt: -1, _id: -1 });
ArticleSchema.index({ normalizedUrl: 1 });
ArticleSchema.index({ sourceId: 1, publishedAt: -1 });
ArticleSchema.index({ clusterId: 1, _id: 1 });
ArticleSchema.index({ trendPack: 1, publishedAt: -1 });
ArticleSchema.index({ is2026Trend: 1, jargonScore: -1 });
ArticleSchema.index({ "variants.id": 1 }, { sparse: true });
ArticleSchema.index({ "variants.language": 1, "variants.updatedAt": -1 });

const DedupClusterSchema = new Schema(
  {
    runId: { type: String, default: "legacy_mongodb" },
    primaryArticleId: { type: Schema.Types.ObjectId, ref: "Article", required: true },
    memberArticleIds: { type: [Schema.Types.ObjectId], ref: "Article", default: [] },
    methodSummary: { type: String, default: null },
    createdAt: { type: Date, default: Date.now },
  },
  { ...baseOptions, collection: "dedup_clusters" },
);
DedupClusterSchema.index({ runId: 1, createdAt: -1 });
DedupClusterSchema.index({ primaryArticleId: 1 });
DedupClusterSchema.index({ memberArticleIds: 1 });

const DedupRunCandidateSchema = new Schema(
  {
    articleId: { type: Schema.Types.ObjectId, ref: "Article", required: true },
    normalizedUrl: { type: String, required: true },
    title: { type: String, required: true },
    contentHash: { type: String, required: true },
    publishedAt: { type: Date, default: null },
    simhashHex: { type: String, required: true },
    embeddingDim: { type: Number, required: true },
  },
  { _id: false, versionKey: false, strict: "throw" },
);

const DedupRunClusterSchema = new Schema(
  {
    clusterIndex: { type: Number, required: true },
    primaryArticleId: { type: Schema.Types.ObjectId, ref: "Article", required: true },
    memberArticleIds: { type: [Schema.Types.ObjectId], ref: "Article", default: [] },
    methodSummary: { type: String, required: true },
  },
  { _id: false, versionKey: false, strict: "throw" },
);

const DedupRunEventSchema = new Schema(
  {
    eventId: { type: String, required: true },
    idempotencyKey: { type: String, required: true },
    topic: { type: String, required: true },
    aggregateId: { type: String, required: true },
    correlationId: { type: String, required: true },
    version: { type: Number, required: true },
    payload: { type: Schema.Types.Mixed, default: {} },
    occurredAt: { type: Date, required: true },
  },
  { _id: false, versionKey: false, strict: "throw" },
);

const DedupRunSchema = new Schema(
  {
    runId: { type: String, required: true, unique: true, immutable: true },
    status: { type: String, enum: ["success", "failed"], required: true },
    trigger: { type: String, enum: ["pipeline", "api", "manual"], required: true },
    days: { type: Number, required: true, min: 1, max: 30 },
    cutoffAt: { type: Date, required: true },
    startedAt: { type: Date, required: true },
    finishedAt: { type: Date, required: true },
    candidateCount: { type: Number, required: true, min: 0 },
    clusterCount: { type: Number, required: true, min: 0 },
    duplicatesCount: { type: Number, required: true, min: 0 },
    error: { type: String, default: null },
    candidates: { type: [DedupRunCandidateSchema], default: [] },
    clusters: { type: [DedupRunClusterSchema], default: [] },
    events: { type: [DedupRunEventSchema], default: [] },
  },
  { ...baseOptions, collection: "dedup_runs", timestamps: true },
);
DedupRunSchema.index({ finishedAt: -1, runId: 1 });
DedupRunSchema.index({ status: 1, finishedAt: -1 });
DedupRunSchema.index({ "candidates.articleId": 1, finishedAt: -1 });
DedupRunSchema.index({ runId: 1, "events.eventId": 1 }, { unique: true, sparse: true });

const DailyPostItemSchema = new Schema(
  {
    articleId: { type: Schema.Types.ObjectId, ref: "Article", required: true },
    position: { type: Number, required: true, min: 0 },
    rationale: { type: String, default: null },
  },
  { _id: false, versionKey: false, strict: "throw" },
);

const DailyPostSchema = new Schema(
  {
    postDate: { type: String, required: true, unique: true },
    headline: { type: String, required: true },
    contentMarkdown: { type: String, required: true },
    contentText: { type: String, required: true },
    generatedBy: { type: String, required: true },
    metadata: { type: Schema.Types.Mixed, default: null },
    items: { type: [DailyPostItemSchema], default: [] },
    createdAt: { type: Date, default: Date.now },
  },
  { ...baseOptions, collection: "daily_posts" },
);
DailyPostSchema.index({ postDate: -1 });
DailyPostSchema.index({ "items.articleId": 1 });

const PipelineRunSchema = new Schema(
  {
    _id: { type: String, required: true, immutable: true },
    trigger: { type: String, enum: Object.values(RunTrigger), required: true },
    status: { type: String, enum: Object.values(RunStatus), required: true },
    startedAt: { type: Date, default: Date.now },
    finishedAt: { type: Date, default: null },
    durationMs: { type: Number, default: null, min: 0 },
    itemsIngested: { type: Number, default: 0, min: 0 },
    itemsNormalized: { type: Number, default: 0, min: 0 },
    duplicatesCount: { type: Number, default: 0, min: 0 },
    errorsCount: { type: Number, default: 0, min: 0 },
    selectedCount: { type: Number, default: 0, min: 0 },
    correlationId: { type: String, default: null },
    traceId: { type: String, default: null },
    summary: { type: Schema.Types.Mixed, default: null },
  },
  { ...baseOptions, collection: "pipeline_runs" },
);
PipelineRunSchema.index({ status: 1, startedAt: -1 });
PipelineRunSchema.index({ startedAt: -1, _id: 1 });

const PipelineOperationCommandSchema = new Schema(
  {
    commandId: { type: String, required: true, unique: true, immutable: true },
    operation: { type: String, enum: ["trigger", "retry_failed_sources"], required: true, immutable: true },
    actorId: { type: String, required: true, immutable: true },
    clientId: { type: String, required: true, immutable: true },
    idempotencyKey: { type: String, required: true, immutable: true },
    requestHash: { type: String, required: true, immutable: true },
    confirmationHash: { type: String, required: true, immutable: true },
    reason: { type: String, required: true, immutable: true },
    sourceIds: { type: [String], required: true, immutable: true },
    originalRunId: { type: String, default: null, immutable: true },
    runId: { type: String, required: true, unique: true, immutable: true },
    eventId: { type: String, required: true, unique: true, immutable: true },
    correlationId: { type: String, required: true, immutable: true },
    status: {
      type: String,
      enum: ["accepted", "dispatching", "running", "completed", "partial", "failed"],
      required: true,
    },
    active: { type: Boolean, required: true, default: true },
    activeSlot: { type: String, required: true, default: "manual", immutable: true },
    acceptedAt: { type: Date, required: true, immutable: true },
    dispatchAttempts: { type: Number, default: 0, min: 0 },
    failureCode: { type: String, default: null },
    claimedBy: { type: String, default: null },
    claimedAt: { type: Date, default: null },
    nextDispatchAt: { type: Date, default: Date.now },
  },
  { ...baseOptions, collection: "pipeline_operation_commands", timestamps: true },
);
PipelineOperationCommandSchema.index({ actorId: 1, operation: 1, idempotencyKey: 1 }, { unique: true });
PipelineOperationCommandSchema.index(
  { activeSlot: 1 },
  { unique: true, partialFilterExpression: { active: true } },
);
PipelineOperationCommandSchema.index({ status: 1, nextDispatchAt: 1, acceptedAt: 1, commandId: 1 });
PipelineOperationCommandSchema.index({ actorId: 1, acceptedAt: -1, commandId: 1 });

const PipelineOperationAuditSchema = new Schema(
  {
    auditId: { type: String, required: true, unique: true, immutable: true },
    commandId: { type: String, default: null, immutable: true },
    runId: { type: String, default: null, immutable: true },
    correlationId: { type: String, default: null, immutable: true },
    traceId: { type: String, default: null, immutable: true },
    actorId: { type: String, required: true, immutable: true },
    clientId: { type: String, required: true, immutable: true },
    operation: { type: String, required: true, immutable: true },
    decision: { type: String, enum: ["accepted", "rejected", "dispatch_started", "run_started", "completed", "failed"], required: true, immutable: true },
    reasonCode: { type: String, required: true, immutable: true },
    requestHash: { type: String, default: null, immutable: true },
    occurredAt: { type: Date, required: true, immutable: true },
  },
  { ...baseOptions, collection: "pipeline_operation_audit", timestamps: false },
);
PipelineOperationAuditSchema.index({ commandId: 1, occurredAt: 1, auditId: 1 });
PipelineOperationAuditSchema.index({ actorId: 1, occurredAt: -1, auditId: 1 });

const PipelineLogSchema = new Schema(
  {
    runId: { type: String, required: true },
    ts: { type: Date, default: Date.now },
    level: { type: String, required: true },
    step: { type: String, required: true },
    sourceId: { type: Schema.Types.ObjectId, ref: "Source", default: null },
    message: { type: String, required: true },
    payload: { type: Schema.Types.Mixed, default: null },
    durationMs: { type: Number, default: null },
    correlationId: { type: String, default: null },
    traceId: { type: String, default: null },
    spanId: { type: String, default: null },
  },
  { ...baseOptions, collection: "pipeline_logs" },
);
PipelineLogSchema.index({ runId: 1, ts: -1 });
PipelineLogSchema.index({ level: 1, ts: -1 });
PipelineLogSchema.index({ step: 1, ts: -1 });
PipelineLogSchema.index({ sourceId: 1, ts: -1 }, { sparse: true });
PipelineLogSchema.index({ correlationId: 1, ts: -1 }, { sparse: true });
PipelineLogSchema.index({ traceId: 1, ts: -1 }, { sparse: true });

const ScraperImprovementGovernanceCheckSchema = new Schema(
  {
    id: { type: String, required: true },
    passed: { type: Boolean, required: true },
    detail: { type: String, required: true },
  },
  { _id: false },
);

const ScraperImprovementGovernanceSchema = new Schema(
  {
    policyVersion: { type: String, required: true },
    decision: { type: String, enum: ["allow", "legacy_unverified"], required: true },
    principlesApplied: { type: [String], default: [] },
    skillsetsApplied: { type: [String], default: [] },
    checks: { type: [ScraperImprovementGovernanceCheckSchema], default: [] },
    humanApprovalRequired: { type: Boolean, required: true },
    sandboxRequired: { type: Boolean, required: true },
    toolAuthority: { type: String, enum: ["none"], required: true },
  },
  { _id: false },
);

const ScraperImprovementImplementationSchema = new Schema(
  {
    status: {
      type: String,
      enum: ["not_requested", "queued", "running", "succeeded", "failed"],
      required: true,
      default: "not_requested",
    },
    requestId: { type: String, default: null },
    requestedAt: { type: Date, default: null },
    startedAt: { type: Date, default: null },
    finishedAt: { type: Date, default: null },
    lastError: { type: String, default: null, maxlength: 2000 },
  },
  { _id: false },
);

const ScraperImprovementProposalSchema = new Schema(
  {
    _id: { type: String, required: true, immutable: true },
    runId: { type: String, required: true },
    sourceId: { type: String, required: true },
    sourceName: { type: String, required: true },
    advisoryAction: { type: String, required: true },
    diagnosis: { type: String, required: true },
    issueCodes: { type: [String], default: [] },
    requestedReason: { type: String, required: true },
    requestedBy: { type: String, required: true },
    status: { type: String, enum: ["proposed", "approved_for_sandbox", "rejected"], required: true },
    changeType: { type: String, enum: ["source_config_patch", "selector_fixture", "connector_refactor", "access_policy_review", "no_change"], required: true },
    title: { type: String, required: true },
    rationale: { type: String, required: true },
    targetAreas: { type: [String], default: [] },
    validationSteps: { type: [String], default: [] },
    riskLevel: { type: String, enum: ["low", "medium", "high"], required: true },
    provider: { type: String, required: true },
    model: { type: String, required: true },
    durationMs: { type: Number, required: true, min: 0 },
    governance: { type: ScraperImprovementGovernanceSchema, required: true },
    implementation: { type: ScraperImprovementImplementationSchema, required: true },
    createdAt: { type: Date, required: true },
    decidedAt: { type: Date, default: null },
    decidedBy: { type: String, default: null },
    decisionReason: { type: String, default: null },
  },
  { ...baseOptions, collection: "scraper_improvement_proposals" },
);
ScraperImprovementProposalSchema.index({ runId: 1, sourceId: 1 }, { unique: true });
ScraperImprovementProposalSchema.index({ status: 1, createdAt: -1 });
ScraperImprovementProposalSchema.index({ "implementation.status": 1, "implementation.requestedAt": -1 });

const PostedNewsSchema = new Schema(
  {
    id: { type: String, default: () => crypto.randomUUID(), unique: true, immutable: true },
    dedupeKey: { type: String, required: true, unique: true },
    newsletterDocumentId: { type: String, required: true },
    collectionId: { type: String, required: true },
    articleId: { type: Schema.Types.ObjectId, ref: "Article", required: true },
    language: { type: String, required: true },
    sourceTitle: { type: String, required: true },
    sourceUrl: { type: String, required: true },
    sourcePublishedAt: { type: Date, default: null },
    rewrittenText: { type: String, required: true },
    mediaUrl: { type: String, default: null },
    contentHash: { type: String, required: true },
    agentProvider: { type: String, required: true },
    agentModel: { type: String, required: true },
    agentMode: { type: String, required: true },
    agentAudit: { type: Schema.Types.Mixed, default: null },
    status: { type: String, default: "posting" },
    workflowKind: { type: String, default: "newsletter_publish" },
    approvalStatus: { type: String, enum: ["pending", "approved", "rejected"], default: "pending" },
    approvedBy: { type: String, default: null },
    approvedAt: { type: Date, default: null },
    channel: { type: String, default: "x" },
    dryRunReceipt: { type: Schema.Types.Mixed, default: null },
    approvalHistory: { type: [Schema.Types.Mixed], default: [] },
    xPostId: { type: String, default: null },
    xPostUrl: { type: String, default: null },
    postedAt: { type: Date, default: null },
    lastError: { type: String, default: null },
  },
  { ...baseOptions, collection: "posted_news", timestamps: true },
);
PostedNewsSchema.index(
  { xPostId: 1 },
  { unique: true, partialFilterExpression: { xPostId: { $type: "string" } } },
);
PostedNewsSchema.index({ newsletterDocumentId: 1, collectionId: 1 });
PostedNewsSchema.index({ articleId: 1, createdAt: -1 });
PostedNewsSchema.index({ status: 1, createdAt: -1 });
PostedNewsSchema.index({ status: 1, sourcePublishedAt: -1, articleId: 1 });

const HarnessStepSchema = new Schema(
  {
    id: { type: String, default: () => crypto.randomUUID() },
    sequence: { type: Number, required: true },
    name: { type: String, required: true },
    status: { type: String, enum: Object.values(AiHarnessStepStatus), required: true },
    inputSha256: { type: String, default: null },
    outputSha256: { type: String, default: null },
    preview: { type: String, default: null },
    durationMs: { type: Number, default: null },
    errorCode: { type: String, default: null },
    errorMessage: { type: String, default: null },
    createdAt: { type: Date, default: Date.now },
  },
  { _id: false, versionKey: false, strict: "throw" },
);

const HarnessEvaluationSchema = new Schema(
  {
    id: { type: String, default: () => crypto.randomUUID() },
    fixtureId: { type: String, default: null },
    evaluator: { type: String, required: true },
    status: { type: String, required: true },
    score: { type: Number, default: null },
    details: { type: Schema.Types.Mixed, default: null },
    createdAt: { type: Date, default: Date.now },
  },
  { _id: false, versionKey: false, strict: "throw" },
);

const AiHarnessRunSchema = new Schema(
  {
    id: { type: String, default: () => crypto.randomUUID(), unique: true, immutable: true },
    taskId: { type: String, required: true },
    taskVersion: { type: Number, required: true },
    policyVersion: { type: Number, default: null },
    pipelineRunId: { type: String, default: null },
    articleId: { type: Schema.Types.ObjectId, ref: "Article", default: null },
    correlationId: { type: String, required: true },
    status: { type: String, enum: Object.values(AiHarnessRunStatus), default: AiHarnessRunStatus.running },
    provider: { type: String, default: null },
    model: { type: String, default: null },
    inputSha256: { type: String, required: true },
    inputPreview: { type: String, default: null },
    outputSha256: { type: String, default: null },
    outputPreview: { type: String, default: null },
    metadata: { type: Schema.Types.Mixed, default: null },
    errorCode: { type: String, default: null },
    errorMessage: { type: String, default: null },
    startedAt: { type: Date, default: Date.now },
    finishedAt: { type: Date, default: null },
    durationMs: { type: Number, default: null },
    steps: { type: [HarnessStepSchema], default: [] },
    evaluations: { type: [HarnessEvaluationSchema], default: [] },
  },
  { ...baseOptions, collection: "ai_harness_runs", timestamps: true },
);
AiHarnessRunSchema.index({ taskId: 1, taskVersion: 1, startedAt: -1 });
AiHarnessRunSchema.index({ status: 1, startedAt: -1 });
AiHarnessRunSchema.index({ pipelineRunId: 1, startedAt: -1 }, { sparse: true });
AiHarnessRunSchema.index({ articleId: 1, startedAt: -1 }, { sparse: true });
AiHarnessRunSchema.index({ correlationId: 1 });
AiHarnessRunSchema.index({ "steps.status": 1, startedAt: -1 });

const InternalAuthTokenSchema = new Schema(
  {
    username: { type: String, required: true },
    jti: { type: String, required: true, unique: true },
    tokenHash: { type: String, required: true },
    tokenActive: { type: Boolean, default: true },
    issuedAt: { type: Date, default: Date.now },
    expiresAt: { type: Date, required: true },
    lastUsedAt: { type: Date, default: null },
    revokedAt: { type: Date, default: null },
    revokedReason: { type: String, default: null },
  },
  {
    ...baseOptions,
    collection: "internal_auth_tokens",
    timestamps: true,
    // The unique active-session index has a legacy-data reconciliation step.
    // Keep automatic model initialization from racing that migration.
    autoIndex: false,
  },
);
InternalAuthTokenSchema.index(
  { username: 1 },
  {
    unique: true,
    partialFilterExpression: { tokenActive: true },
    name: "unique_active_internal_auth_token_per_username",
  },
);
InternalAuthTokenSchema.index({ expiresAt: 1 });

const InternalAuthAttemptStateSchema = new Schema(
  {
    _id: { type: String, required: true, immutable: true },
    scopeKind: { type: String, enum: ["account", "account_source"], required: true, immutable: true },
    accountKey: { type: String, required: true, immutable: true },
    sourceKey: { type: String, required: true, immutable: true },
    // Source identities are mapped to 64 opaque deterministic buckets. This
    // caps attacker-controlled document cardinality while retaining an
    // account+source budget alongside the global account budget.
    sourceBucket: { type: Number, min: 0, max: 63, default: null, immutable: true },
    failedAttempts: { type: Number, required: true, min: 0, default: 0 },
    lastFailedAt: { type: Date, default: null },
    lockUntil: { type: Date, default: null },
    rateWindowStartedAt: { type: Date, required: true },
    rateRequestCount: { type: Number, required: true, min: 0, default: 0 },
    rateBlockedUntil: { type: Date, default: null },
    expiresAt: { type: Date, required: true },
  },
  { ...baseOptions, collection: "internal_auth_attempt_states", timestamps: true },
);
InternalAuthAttemptStateSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const InternalAuthPasskeySchema = new Schema(
  {
    _id: { type: String, required: true, immutable: true },
    publicKey: { type: Buffer, required: true },
    counter: { type: Number, required: true, min: 0 },
    username: { type: String, required: true },
    userHandle: { type: String, required: true },
    rpId: { type: String, required: true },
    displayName: { type: String, required: true, maxlength: 80 },
    deviceType: { type: String, required: true },
    backedUp: { type: Boolean, required: true },
    transports: { type: [String], default: [] },
    bootstrapCredential: { type: Boolean, default: false },
    bootstrapMarker: { type: String, default: undefined },
    lastUsedAt: { type: Date, default: null },
  },
  { ...baseOptions, collection: "internal_auth_passkeys", timestamps: true },
);
InternalAuthPasskeySchema.index({ username: 1, rpId: 1, createdAt: -1 });
InternalAuthPasskeySchema.index(
  { bootstrapMarker: 1 },
  { unique: true, partialFilterExpression: { bootstrapMarker: { $type: "string" } } },
);

const InternalAuthPasskeyChallengeSchema = new Schema(
  {
    _id: { type: String, required: true, immutable: true },
    ceremony: { type: String, enum: ["registration", "authentication", "enrollment_code"], required: true },
    challenge: { type: String, required: true },
    origin: { type: String, required: true },
    rpId: { type: String, required: true },
    username: { type: String, required: true },
    userHandle: { type: String, default: null },
    authorization: { type: String, enum: ["bootstrap", "session", "enrollment_code"], required: true },
    sessionSubject: { type: String, default: null },
    sessionJti: { type: String, default: null },
    expiresAt: { type: Date, required: true },
  },
  { ...baseOptions, collection: "internal_auth_passkey_challenges", timestamps: true },
);
InternalAuthPasskeyChallengeSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const RuntimeSecretSchema = new Schema(
  {
    _id: { type: String, required: true, immutable: true },
    encryptedValue: { type: String, required: true },
    maskedPreview: { type: String, default: null },
  },
  { ...baseOptions, collection: "runtime_secrets", timestamps: true },
);
RuntimeSecretSchema.index({ updatedAt: -1 });

const XOAuthAttemptSchema = new Schema(
  {
    _id: { type: String, required: true, immutable: true },
    encryptedCodeVerifier: { type: String, required: true },
    expiresAt: { type: Date, required: true },
  },
  { ...baseOptions, collection: "x_oauth_attempts", timestamps: true },
);
XOAuthAttemptSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const XOAuthConnectionSchema = new Schema(
  {
    _id: { type: String, required: true, immutable: true },
    status: { type: String, enum: ["active", "disconnected"], required: true },
    accountId: { type: String, required: true },
    username: { type: String, required: true },
    scopes: { type: [String], default: [] },
    tokenType: { type: String, required: true },
    accessTokenExpiresAt: { type: Date, required: true },
    connectedAt: { type: Date, required: true },
    refreshedAt: { type: Date, default: null },
    disconnectedAt: { type: Date, default: null },
  },
  { ...baseOptions, collection: "x_oauth_connections", timestamps: true },
);
XOAuthConnectionSchema.index({ status: 1, username: 1 });

const NewsletterDocumentSchema = new Schema(
  {
    _id: { type: String, required: true, immutable: true },
    postDate: { type: String, required: true },
    dailyPostId: { type: Schema.Types.ObjectId, ref: "DailyPost", default: null },
    pipelineRunId: { type: String, default: null },
    status: { type: String, enum: Object.values(NewsletterDocStatus), default: NewsletterDocStatus.draft },
    document: { type: Schema.Types.Mixed, required: true },
  },
  { ...baseOptions, collection: "newsletter_documents", timestamps: true },
);
NewsletterDocumentSchema.index({ postDate: -1 });
NewsletterDocumentSchema.index({ status: 1, updatedAt: -1 });
NewsletterDocumentSchema.index({ dailyPostId: 1 }, { sparse: true });

const LocalLlmPromptRunSchema = new Schema(
  {
    id: { type: String, default: () => crypto.randomUUID(), unique: true, immutable: true },
    ownerId: { type: String, required: true, immutable: true, maxlength: 64 },
    articleId: { type: Schema.Types.ObjectId, ref: "Article", default: null },
    articleSnapshot: { type: Schema.Types.Mixed, default: null },
    label: { type: String, default: null },
    status: { type: String, default: "success" },
    errorMessage: { type: String, default: null },
    endpointUrl: { type: String, required: true },
    model: { type: String, required: true },
    systemPrompt: { type: String, default: null },
    userPrompt: { type: String, required: true },
    includeArticleContext: { type: Boolean, default: false },
    temperature: { type: Number, default: null },
    maxTokens: { type: Number, default: null },
    request: { type: Schema.Types.Mixed, default: null },
    response: { type: Schema.Types.Mixed, default: null },
    responseText: { type: String, default: null },
    durationMs: { type: Number, default: null },
    createdAt: { type: Date, default: Date.now },
  },
  { ...baseOptions, collection: "local_llm_prompt_runs" },
);
LocalLlmPromptRunSchema.index({ ownerId: 1, articleId: 1, createdAt: -1 });
LocalLlmPromptRunSchema.index({ ownerId: 1, status: 1, createdAt: -1 });
LocalLlmPromptRunSchema.index({ ownerId: 1, createdAt: -1, id: 1 });

const ChatMessageSchema = new Schema(
  {
    id: { type: String, default: () => crypto.randomUUID() },
    role: { type: String, required: true },
    content: { type: String, required: true },
    request: { type: Schema.Types.Mixed, default: null },
    response: { type: Schema.Types.Mixed, default: null },
    durationMs: { type: Number, default: null },
    createdAt: { type: Date, default: Date.now },
  },
  { _id: false, versionKey: false, strict: "throw" },
);

const LocalLlmChatSessionSchema = new Schema(
  {
    id: { type: String, default: () => crypto.randomUUID(), unique: true, immutable: true },
    ownerId: { type: String, required: true, immutable: true, maxlength: 64 },
    title: { type: String, required: true },
    articleId: { type: Schema.Types.ObjectId, ref: "Article", default: null },
    articleSnapshot: { type: Schema.Types.Mixed, default: null },
    provider: { type: String, enum: ["local", "huggingface"], default: null },
    endpointUrl: { type: String, required: true },
    model: { type: String, required: true },
    systemPrompt: { type: String, default: null },
    articleContext: { type: String, default: null },
    messages: { type: [ChatMessageSchema], default: [] },
  },
  { ...baseOptions, collection: "local_llm_chat_sessions", timestamps: true },
);
LocalLlmChatSessionSchema.index({ ownerId: 1, articleId: 1, updatedAt: -1 });
LocalLlmChatSessionSchema.index({ ownerId: 1, updatedAt: -1, id: 1 });
LocalLlmChatSessionSchema.index({ ownerId: 1, "messages.id": 1 });

const InventorySchema = new Schema(
  {
    warehouseCode: { type: String, required: true },
    quantity: { type: Schema.Types.BigInt, required: true, min: 0 },
  },
  { _id: false, versionKey: false, strict: "throw" },
);

const CatalogVendorSchema = new Schema(
  {
    code: { type: String, required: true, unique: true, immutable: true },
    displayName: { type: String, required: true },
  },
  { ...baseOptions, collection: "catalog_vendors", timestamps: true },
);

const CatalogCategorySchema = new Schema(
  {
    code: { type: String, required: true, unique: true, immutable: true },
    displayName: { type: String, required: true },
  },
  { ...baseOptions, collection: "catalog_categories", timestamps: true },
);

const CatalogWarehouseSchema = new Schema(
  {
    code: { type: String, required: true, unique: true, immutable: true },
    name: { type: String, required: true },
  },
  { ...baseOptions, collection: "catalog_warehouses", timestamps: true },
);

const CatalogProductSchema = new Schema(
  {
    id: { type: String, default: () => crypto.randomUUID(), unique: true, immutable: true },
    vendorCode: { type: String, required: true },
    sku: { type: String, required: true },
    categoryCode: { type: String, required: true },
    name: { type: String, required: true },
    description: { type: String, default: null },
    priceCents: { type: Schema.Types.BigInt, required: true, min: 0 },
    version: { type: Number, default: 1, min: 1 },
    inventory: { type: [InventorySchema], default: [] },
  },
  { ...baseOptions, collection: "catalog_products", timestamps: true },
);
CatalogProductSchema.index({ vendorCode: 1, sku: 1 }, { unique: true });
CatalogProductSchema.index({ categoryCode: 1, priceCents: 1, id: 1 });
CatalogProductSchema.index({ vendorCode: 1, priceCents: 1, id: 1 });
CatalogProductSchema.index({ createdAt: -1, id: 1 });
CatalogProductSchema.index({ "inventory.warehouseCode": 1, id: 1 });

const CatalogImportJobSchema = new Schema(
  {
    id: { type: String, required: true, unique: true, immutable: true },
    vendorCode: { type: String, required: true },
    idempotencyKey: { type: String, required: true },
    sourceSha256: { type: String, required: true },
    status: { type: String, required: true },
    summary: { type: Schema.Types.Mixed, default: null },
  },
  { ...baseOptions, collection: "catalog_import_jobs", timestamps: true },
);
CatalogImportJobSchema.index({ vendorCode: 1, idempotencyKey: 1 }, { unique: true });
CatalogImportJobSchema.index({ vendorCode: 1, sourceSha256: 1 });
CatalogImportJobSchema.index({ status: 1, createdAt: -1 });

const CatalogMigrationChangeSchema = new Schema(
  {
    productId: { type: String, required: true },
    oldCategoryCode: { type: String, required: true },
    newCategoryCode: { type: String, required: true },
    expectedVersion: { type: Number, required: true },
    appliedVersion: { type: Number, required: true },
    rolledBackAt: { type: Date, default: null },
  },
  { _id: false, versionKey: false, strict: "throw" },
);

const CatalogMigrationRunSchema = new Schema(
  {
    id: { type: String, required: true, unique: true, immutable: true },
    idempotencyKey: { type: String, required: true, unique: true },
    requestSha256: { type: String, required: true },
    actorId: { type: String, required: true },
    migrationType: { type: String, required: true },
    status: { type: String, required: true },
    fromCategoryCode: { type: String, default: null },
    toCategoryCode: { type: String, default: null },
    completedAt: { type: Date, default: null },
    rolledBackAt: { type: Date, default: null },
    rollbackActorId: { type: String, default: null },
    changes: { type: [CatalogMigrationChangeSchema], default: [] },
  },
  { ...baseOptions, collection: "catalog_migration_runs", timestamps: { createdAt: true, updatedAt: false } },
);
CatalogMigrationRunSchema.index({ status: 1, createdAt: -1 });
CatalogMigrationRunSchema.index({ "changes.productId": 1 });

const DeliveryStateSchema = new Schema(
  {
    id: { type: String, default: () => crypto.randomUUID() },
    status: { type: String, default: "pending" },
    attempts: { type: Number, default: 0, min: 0 },
    nextAttemptAt: { type: Date, default: Date.now },
    claimedBy: { type: String, default: null },
    claimedAt: { type: Date, default: null },
    dispatchedAt: { type: Date, default: null },
    lastError: { type: String, default: null },
  },
  { _id: false, versionKey: false, strict: "throw" },
);

const CatalogOutboxEventSchema = new Schema(
  {
    id: { type: String, required: true, unique: true, immutable: true },
    aggregateId: { type: String, required: true },
    aggregateVersion: { type: Number, required: true },
    eventType: { type: String, required: true },
    payload: { type: Schema.Types.Mixed, required: true },
    projection: { type: DeliveryStateSchema, default: () => ({}) },
    broker: { type: DeliveryStateSchema, default: () => ({}) },
  },
  { ...baseOptions, collection: "catalog_outbox_events", timestamps: true },
);
CatalogOutboxEventSchema.index({ aggregateId: 1, aggregateVersion: 1, eventType: 1 }, { unique: true });
CatalogOutboxEventSchema.index({ "projection.status": 1, "projection.nextAttemptAt": 1, createdAt: 1 });
CatalogOutboxEventSchema.index({ "broker.status": 1, "broker.nextAttemptAt": 1, createdAt: 1 });
CatalogOutboxEventSchema.index({ "projection.status": 1, createdAt: 1 });
CatalogOutboxEventSchema.index({ "broker.status": 1, createdAt: 1 });
CatalogOutboxEventSchema.index({ "broker.id": 1 }, { unique: true });

const RuntimeLeaseSchema = new Schema(
  {
    name: { type: String, required: true, unique: true, immutable: true },
    ownerId: { type: String, required: true },
    lockToken: { type: String, required: true },
    acquiredAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
    updatedAt: { type: Date, required: true },
    fencingEpoch: { type: Number, required: true, default: 0 },
  },
  { ...baseOptions, collection: "runtime_leases" },
);
RuntimeLeaseSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const EventOutboxSchema = new Schema(
  {
    eventId: { type: String, required: true, unique: true, immutable: true },
    idempotencyKey: { type: String, required: true },
    topic: { type: String, required: true },
    key: { type: String, required: true },
    aggregateId: { type: String, required: true },
    correlationId: { type: String, required: true },
    version: { type: Number, required: true, min: 1 },
    offset: { type: Number, required: true, min: 1 },
    occurredAt: { type: Date, required: true },
    publishedAt: { type: Date, required: true },
    payload: { type: Schema.Types.Mixed, required: true },
    source: { type: String, default: null },
    attempts: { type: Number, default: 0, min: 0 },
    maxAttempts: { type: Number, required: true, min: 1 },
    status: { type: String, enum: ["pending", "processing", "dispatched", "failed", "dead"], default: "pending" },
    nextAttemptAt: { type: Date, default: Date.now },
    claimedBy: { type: String, default: null },
    claimedAt: { type: Date, default: null },
    dispatchedAt: { type: Date, default: null },
    lastError: { type: String, default: null },
  },
  { ...baseOptions, collection: "event_outbox", timestamps: true },
);
EventOutboxSchema.index({ topic: 1, idempotencyKey: 1 }, { unique: true });
EventOutboxSchema.index({ status: 1, nextAttemptAt: 1, createdAt: 1, eventId: 1 });
EventOutboxSchema.index({ status: 1, createdAt: 1 });
EventOutboxSchema.index({ claimedAt: 1 }, { partialFilterExpression: { status: "processing" } });
EventOutboxSchema.index({ aggregateId: 1, version: 1 });

const ShortsPublishReceiptSchema = new Schema(
  {
    idempotencyKey: { type: String, required: true, immutable: true },
    shortId: { type: String, required: true },
    dryRun: { type: Boolean, required: true },
    results: { type: Schema.Types.Mixed, required: true },
    outboxEvent: { type: Schema.Types.Mixed, required: true },
  },
  { ...baseOptions, collection: "shorts_publish_receipts", timestamps: true },
);
ShortsPublishReceiptSchema.index({ idempotencyKey: 1 }, { unique: true });
ShortsPublishReceiptSchema.index({ shortId: 1, createdAt: -1 });

const EventDeadLetterSchema = new Schema(
  {
    id: { type: String, required: true, unique: true, immutable: true },
    eventId: { type: String, required: true, unique: true, immutable: true },
    firstDeadAt: { type: Date, required: true },
    lastDeadAt: { type: Date, required: true },
    deadCount: { type: Number, default: 1, min: 1 },
    replayCount: { type: Number, default: 0, min: 0 },
    lastReplayAt: { type: Date, default: null },
    status: { type: String, enum: ["dead", "requeued", "resolved"], default: "dead" },
  },
  { ...baseOptions, collection: "event_dead_letters", timestamps: true },
);
EventDeadLetterSchema.index({ status: 1, lastDeadAt: -1, eventId: 1 });

const EventReplayAuditSchema = new Schema(
  {
    id: { type: String, required: true, unique: true, immutable: true },
    eventId: { type: String, required: true },
    requestedAt: { type: Date, required: true },
    requestedBy: { type: String, required: true },
    reason: { type: String, default: null },
    outcome: { type: String, required: true },
    previousStatus: { type: String, default: null },
    nextStatus: { type: String, default: null },
    attemptsBefore: { type: Number, default: null },
    attemptsAfter: { type: Number, default: null },
    errorSnapshot: { type: String, default: null },
  },
  { ...baseOptions, collection: "event_replay_audit" },
);
EventReplayAuditSchema.index({ eventId: 1, requestedAt: -1 });
EventReplayAuditSchema.index({ requestedAt: -1, id: 1 });

const EventDispatchRunSchema = new Schema(
  {
    id: { type: String, required: true, unique: true, immutable: true },
    consumerId: { type: String, required: true },
    provider: { type: String, required: true },
    startedAt: { type: Date, required: true },
    finishedAt: { type: Date, required: true },
    claimed: { type: Number, required: true, min: 0 },
    dispatched: { type: Number, required: true, min: 0 },
    failed: { type: Number, required: true, min: 0 },
    dead: { type: Number, required: true, min: 0 },
    status: { type: String, required: true },
    reason: { type: String, default: null },
  },
  { ...baseOptions, collection: "event_dispatch_runs" },
);
EventDispatchRunSchema.index({ startedAt: -1, id: 1 });

const EventConsumerOffsetSchema = new Schema(
  {
    id: { type: String, required: true, unique: true, immutable: true },
    consumerId: { type: String, required: true },
    topic: { type: String, required: true },
    lastEventId: { type: String, required: true },
    lastDispatchedAt: { type: Date, required: true },
  },
  { ...baseOptions, collection: "event_consumer_offsets", timestamps: true },
);
EventConsumerOffsetSchema.index({ consumerId: 1, topic: 1 }, { unique: true });

const EventConsumerInboxSchema = new Schema(
  {
    consumerGroup: { type: String, required: true, immutable: true },
    idempotencyKey: { type: String, required: true, immutable: true },
    eventId: { type: String, required: true },
    topic: { type: String, required: true },
    aggregateId: { type: String, required: true },
    correlationId: { type: String, required: true },
    status: { type: String, enum: ["processing", "completed", "failed"], required: true, default: "processing" },
    claimId: { type: String, required: true },
    claimedBy: { type: String, required: true },
    claimedAt: { type: Date, required: true },
    completedAt: { type: Date, default: null },
    effectId: { type: String, default: null },
    effectResult: { type: Schema.Types.Mixed, default: null },
    deliveryAttempts: { type: Number, required: true, default: 1, min: 1 },
    duplicateCount: { type: Number, required: true, default: 0, min: 0 },
    lastError: { type: String, default: null },
  },
  { ...baseOptions, collection: "event_consumer_inbox", timestamps: true },
);
EventConsumerInboxSchema.index({ consumerGroup: 1, idempotencyKey: 1 }, { unique: true });
EventConsumerInboxSchema.index({ consumerGroup: 1, status: 1, claimedAt: 1 });
EventConsumerInboxSchema.index({ eventId: 1 });

const EventConsumerAuditSchema = new Schema(
  {
    auditId: { type: String, required: true, unique: true, immutable: true },
    consumerGroup: { type: String, required: true, immutable: true },
    consumerId: { type: String, required: true, immutable: true },
    eventId: { type: String, required: true, immutable: true },
    idempotencyKey: { type: String, required: true, immutable: true },
    topic: { type: String, required: true, immutable: true },
    aggregateId: { type: String, required: true, immutable: true },
    correlationId: { type: String, required: true, immutable: true },
    decision: {
      type: String,
      enum: [
        "applied",
        "duplicate_ignored",
        "crash_redelivery_deduplicated",
        "stale_lease_recovered",
        "failed",
        "rejected_invalid",
      ],
      required: true,
      immutable: true,
    },
    effectId: { type: String, default: null, immutable: true },
    partition: { type: Number, default: null, immutable: true },
    offset: { type: String, default: null, immutable: true },
    reasonCode: { type: String, required: true, immutable: true },
    occurredAt: { type: Date, required: true, immutable: true },
  },
  { ...baseOptions, collection: "event_consumer_audit", timestamps: false },
);
EventConsumerAuditSchema.index({ consumerGroup: 1, idempotencyKey: 1, occurredAt: 1 });
EventConsumerAuditSchema.index({ correlationId: 1, occurredAt: 1 });

const CpoSourceConfigSchema = new Schema(
  {
    id: { type: String, required: true, unique: true, immutable: true },
    cpoKey: { type: String, required: true, unique: true, immutable: true },
    cpoName: { type: String, required: true },
    legalNameShort: { type: String, default: null },
    tenantId: { type: String, required: true },
    enabled: { type: Boolean, default: true },
    priority: { type: Number, default: 100 },
    scraperKey: { type: String, required: true },
    sourceType: { type: String, enum: ["official", "aggregator"], required: true },
    targetUrlHint: { type: String, default: null },
    licenseNumber: { type: String, default: null },
    licenseStatus: { type: String, enum: ["active", null], default: null },
    registeredBrands: { type: [String], default: [] },
    catalogAuthority: { type: String, enum: ["epdk", null], default: null },
    lastRunAt: { type: String, default: null },
    lastRunStatus: { type: String, enum: ["success", "partial", "failed", null], default: null },
    lastRunMessage: { type: String, default: null },
    createdAt: { type: String, required: true },
    updatedAt: { type: String, required: true },
  },
  { ...baseOptions, collection: "cpo_source_configs" },
);
CpoSourceConfigSchema.index({ tenantId: 1, enabled: 1, priority: 1, cpoKey: 1 });
CpoSourceConfigSchema.index({ enabled: 1, priority: 1, cpoKey: 1 });
CpoSourceConfigSchema.index({ licenseNumber: 1 }, { unique: true, sparse: true });
CpoSourceConfigSchema.index({ catalogAuthority: 1, licenseStatus: 1, enabled: 1 });

const CpoRegistrySchema = new Schema(
  {
    cpoKey: { type: String, required: true, unique: true, immutable: true },
    cpoName: { type: String, required: true },
    sourceType: { type: String, enum: ["official", "aggregator"], required: true },
    pricingUrl: { type: String, required: true },
    status: { type: String, enum: ["active", "researching"], required: true },
    firstSeenAt: { type: String, required: true },
    lastSeenAt: { type: String, required: true },
    latestPricingSnapshotId: { type: String, default: null },
    latestPolicySnapshotId: { type: String, default: null },
    latestReviewEventId: { type: String, default: null },
    createdAt: { type: String, required: true },
    updatedAt: { type: String, required: true },
  },
  { ...baseOptions, collection: "cpo_registry" },
);

const CpoPricingSnapshotSchema = new Schema(
  {
    id: { type: String, required: true, unique: true, immutable: true },
    cpoKey: { type: String, required: true },
    sourceType: { type: String, required: true },
    pricingUrl: { type: String, required: true },
    fingerprint: { type: String, required: true },
    lineCount: { type: Number, required: true },
    fetchedAt: { type: String, required: true },
    sourceUpdatedAt: { type: String, default: null },
    createdAt: { type: String, required: true },
  },
  { ...baseOptions, collection: "cpo_pricing_snapshots" },
);
CpoPricingSnapshotSchema.index({ cpoKey: 1, fetchedAt: -1, id: 1 });
CpoPricingSnapshotSchema.index({ cpoKey: 1, fingerprint: 1 }, { unique: true });

const CpoPricingProductSchema = new Schema(
  {
    id: { type: String, required: true, unique: true, immutable: true },
    cpoKey: { type: String, required: true },
    productName: { type: String, required: true },
    productCategory: { type: String, required: true },
    productDescription: { type: String, default: null },
    connectorType: { type: String, enum: ["ac", "dc", "other"], required: true },
    createdAt: { type: String, required: true },
    updatedAt: { type: String, required: true },
  },
  { ...baseOptions, collection: "cpo_pricing_products" },
);
CpoPricingProductSchema.index({ cpoKey: 1, productName: 1, id: 1 });

const CpoPricingLineSchema = new Schema(
  {
    id: { type: String, required: true, unique: true, immutable: true },
    cpoKey: { type: String, required: true },
    pricingSnapshotId: { type: String, required: true },
    productId: { type: String, required: true },
    categoryName: { type: String, required: true },
    tariffCode: { type: String, required: true },
    connectorLabel: { type: String, required: true },
    connectorType: { type: String, enum: ["ac", "dc", "other"], required: true },
    unitPriceTlPerKwh: { type: Number, required: true },
    powerKwMin: { type: Number, default: null },
    powerKwMax: { type: Number, default: null },
    currency: { type: String, enum: ["TRY"], required: true },
    unit: { type: String, enum: ["TL/kWh"], required: true },
  },
  { ...baseOptions, collection: "cpo_pricing_lines" },
);
CpoPricingLineSchema.index({ pricingSnapshotId: 1, productId: 1, id: 1 });
CpoPricingLineSchema.index({ cpoKey: 1, pricingSnapshotId: 1 });

const CpoPolicySnapshotSchema = new Schema(
  {
    id: { type: String, required: true, unique: true, immutable: true },
    cpoKey: { type: String, required: true },
    sourceType: { type: String, required: true },
    pricingUrl: { type: String, required: true },
    fingerprint: { type: String, required: true },
    clauseCount: { type: Number, required: true },
    fetchedAt: { type: String, required: true },
    createdAt: { type: String, required: true },
  },
  { ...baseOptions, collection: "cpo_policy_snapshots" },
);
CpoPolicySnapshotSchema.index({ cpoKey: 1, fetchedAt: -1, id: 1 });
CpoPolicySnapshotSchema.index({ cpoKey: 1, fingerprint: 1 }, { unique: true });

const CpoPolicyClauseSchema = new Schema(
  {
    id: { type: String, required: true, unique: true, immutable: true },
    cpoKey: { type: String, required: true },
    policySnapshotId: { type: String, required: true },
    clauseKey: { type: String, required: true },
    key: { type: String, required: true },
    title: { type: String, required: true },
    text: { type: String, required: true },
    attributes: { type: Schema.Types.Mixed, default: null },
  },
  { ...baseOptions, collection: "cpo_policy_clauses" },
);
CpoPolicyClauseSchema.index({ policySnapshotId: 1, clauseKey: 1, id: 1 });
CpoPolicyClauseSchema.index({ cpoKey: 1, policySnapshotId: 1 });

const CpoReviewEventSchema = new Schema(
  {
    id: { type: String, required: true, unique: true, immutable: true },
    cpoKey: { type: String, required: true },
    sourceType: { type: String, required: true },
    pricingUrl: { type: String, required: true },
    fetchedAt: { type: String, required: true },
    sourceUpdatedAt: { type: String, default: null },
    pricingSnapshotId: { type: String, required: true },
    policySnapshotId: { type: String, required: true },
    notes: { type: [String], default: [] },
    warnings: { type: [String], default: [] },
    invariantViolations: { type: [Schema.Types.Mixed], default: [] },
    createdAt: { type: String, required: true },
  },
  { ...baseOptions, collection: "cpo_review_events" },
);
CpoReviewEventSchema.index({ cpoKey: 1, fetchedAt: -1, id: 1 });
CpoReviewEventSchema.index({ pricingSnapshotId: 1 });
CpoReviewEventSchema.index({ policySnapshotId: 1 });

const CpoPriceComparisonSchema = new Schema(
  {
    id: { type: String, required: true, unique: true, immutable: true },
    cpoKey: { type: String, required: true },
    reviewEventId: { type: String, required: true },
    fromPricingSnapshotId: { type: String, default: null },
    toPricingSnapshotId: { type: String, required: true },
    fromPolicySnapshotId: { type: String, default: null },
    toPolicySnapshotId: { type: String, required: true },
    hasPriceChange: { type: Boolean, required: true },
    hasPolicyChange: { type: Boolean, required: true },
    totalLinesCompared: { type: Number, required: true },
    changedLinesCount: { type: Number, required: true },
    increasedLinesCount: { type: Number, required: true },
    decreasedLinesCount: { type: Number, required: true },
    addedLinesCount: { type: Number, required: true },
    removedLinesCount: { type: Number, required: true },
    unchangedLinesCount: { type: Number, required: true },
    netDeltaTlPerKwh: { type: Number, required: true },
    maxAbsoluteDeltaTlPerKwh: { type: Number, required: true },
    maxAbsoluteDeltaPercent: { type: Number, default: null },
    createdAt: { type: String, required: true },
  },
  { ...baseOptions, collection: "cpo_price_comparisons" },
);
CpoPriceComparisonSchema.index({ cpoKey: 1, createdAt: -1, id: 1 });
CpoPriceComparisonSchema.index({ reviewEventId: 1 });

const CpoComparisonLineSchema = new Schema(
  {
    id: { type: String, required: true, unique: true, immutable: true },
    comparisonId: { type: String, required: true },
    cpoKey: { type: String, required: true },
    changeType: { type: String, required: true },
    categoryName: { type: String, required: true },
    tariffCode: { type: String, required: true },
    connectorLabel: { type: String, required: true },
    connectorType: { type: String, required: true },
    oldPriceTlPerKwh: { type: Number, default: null },
    newPriceTlPerKwh: { type: Number, default: null },
    deltaAmountTlPerKwh: { type: Number, default: null },
    deltaPercent: { type: Number, default: null },
    absoluteDeltaTlPerKwh: { type: Number, required: true },
    absoluteDeltaPercent: { type: Number, default: null },
  },
  { ...baseOptions, collection: "cpo_comparison_lines" },
);
CpoComparisonLineSchema.index({ comparisonId: 1, id: 1 });
CpoComparisonLineSchema.index({ cpoKey: 1, comparisonId: 1 });

const CpoNotificationSchema = new Schema(
  {
    id: { type: String, required: true, unique: true, immutable: true },
    cpoKey: { type: String, required: true },
    reviewEventId: { type: String, required: true },
    comparisonId: { type: String, required: true },
    level: { type: String, enum: ["info", "warning"], required: true },
    title: { type: String, required: true },
    message: { type: String, required: true },
    acknowledgedAt: { type: String, default: null },
    createdAt: { type: String, required: true },
  },
  { ...baseOptions, collection: "cpo_notifications" },
);
CpoNotificationSchema.index({ cpoKey: 1, acknowledgedAt: 1, createdAt: -1, id: 1 });
CpoNotificationSchema.index({ comparisonId: 1 });

const DataMigrationRunSchema = new Schema(
  {
    id: { type: String, required: true, unique: true, immutable: true },
    sourceFiles: { type: [String], default: [] },
    sourceSha256: { type: String, required: true },
    status: { type: String, enum: ["running", "completed", "failed"], required: true },
    counts: { type: Schema.Types.Mixed, default: {} },
    errorMessages: { type: [String], default: [] },
    startedAt: { type: Date, required: true },
    finishedAt: { type: Date, default: null },
  },
  { ...baseOptions, collection: "data_migration_runs" },
);
DataMigrationRunSchema.index({ startedAt: -1, id: 1 });

const ChannelConfigSchema = new Schema(
  {
    _id: { type: String, required: true, enum: ["x", "youtube", "tiktok", "instagram"] },
    mode: { type: String, enum: ["dry-run", "live"], required: true, default: "dry-run" },
    version: { type: Number, required: true, default: 0 },
    updatedBy: { type: String, default: null },
    updatedAt: { type: Date, default: Date.now },
  },
  { ...baseOptions, collection: "channel_configs", timestamps: false },
);

const ChannelModeAuditSchema = new Schema(
  {
    auditId: { type: String, required: true, unique: true, immutable: true },
    channel: { type: String, required: true, enum: ["x", "youtube", "tiktok", "instagram"], immutable: true },
    fromMode: { type: String, enum: ["dry-run", "live"], required: true, immutable: true },
    toMode: { type: String, enum: ["dry-run", "live"], required: true, immutable: true },
    actor: { type: String, required: true, immutable: true },
    role: { type: String, required: true, immutable: true },
    reason: { type: String, default: null, immutable: true },
    occurredAt: { type: Date, required: true, immutable: true },
  },
  { ...baseOptions, collection: "channel_mode_audit", timestamps: false },
);
ChannelModeAuditSchema.index({ channel: 1, occurredAt: -1, auditId: 1 });

const VaultCredentialSchema = new Schema(
  {
    _id: { type: String, required: true, immutable: true },
    provider: { type: String, required: true },
    authProtocol: { type: String, required: true },
    clientKind: { type: String, required: true },
    secretBackendRef: { type: String, required: true },
    dekKeyId: { type: String, required: true },
    kekVersion: { type: String, required: true },
    status: { type: String, enum: ["active", "deprecated_retiring", "revoked"], required: true },
    retireBy: { type: String, default: null },
    budgetPolicyRef: { type: String, required: true },
    rateLimitPolicyRef: { type: String, required: true },
    lastRotatedAt: { type: Date, required: true },
  },
  { ...baseOptions, collection: "vault_credentials", timestamps: true },
);
VaultCredentialSchema.index({ provider: 1, status: 1 });

const OAuthPkceAttemptSchema = new Schema(
  {
    _id: { type: String, required: true, immutable: true },
    provider: { type: String, required: true },
    encryptedVerifierRef: { type: String, required: true },
    actorOpId: { type: String, required: true },
    redirectUri: { type: String, required: true },
    expiresAt: { type: Date, required: true },
  },
  { ...baseOptions, collection: "oauth_pkce_attempts", timestamps: true },
);
OAuthPkceAttemptSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const SocialConnectionSchema = new Schema(
  {
    _id: { type: String, required: true, immutable: true },
    provider: { type: String, required: true, unique: true },
    featureEnabled: { type: Boolean, required: true, default: false },
    credentialId: { type: String, required: true },
    accountExternalId: { type: String, required: true },
    accountHandle: { type: String, required: true },
    status: {
      type: String,
      enum: ["pending", "active", "expiring", "reauth_required", "disconnected", "revoked"],
      required: true,
    },
    scopes: { type: [String], default: [] },
    tokenType: { type: String, required: true },
    activeTokenVersion: { type: Number, required: true, default: 0 },
    accessTokenExpiresAt: { type: Date, default: null },
    refreshTokenExpiresAt: { type: Date, default: null },
    lastUsedAt: { type: Date, default: null },
    refreshedAt: { type: Date, default: null },
    budgetCapMicroUsd: { type: Number, required: true, default: 0 },
    rateLimitPolicyRef: { type: String, required: true },
  },
  { ...baseOptions, collection: "social_connections", timestamps: true },
);

const VaultTokenVersionSchema = new Schema(
  {
    _id: { type: String, required: true, immutable: true },
    connectionId: { type: String, required: true, immutable: true },
    provider: { type: String, required: true, immutable: true },
    tokenVersion: { type: Number, required: true, min: 1, immutable: true },
    status: { type: String, enum: ["staged", "active", "superseded", "revoked", "compromised"], required: true },
    secretBackendRef: { type: String, required: true, immutable: true },
    dekKeyId: { type: String, required: true, immutable: true },
    kekVersion: { type: String, required: true, immutable: true },
    scopes: { type: [String], default: [] },
    issuedAt: { type: Date, required: true, immutable: true },
    accessTokenExpiresAt: { type: Date, required: true },
    refreshTokenExpiresAt: { type: Date, default: null },
    supersededAt: { type: Date, default: null },
    supersededByVersion: { type: Number, default: null },
    graceExpiresAt: { type: Date, default: null },
    leaseFencingToken: { type: String, required: true, immutable: true },
    importedFrom: { type: String, enum: ["oauth2_pkce", "env_migration"], required: true, immutable: true },
  },
  { ...baseOptions, collection: "vault_token_versions", timestamps: false },
);
VaultTokenVersionSchema.index({ connectionId: 1, tokenVersion: 1 }, { unique: true });
VaultTokenVersionSchema.index(
  { connectionId: 1 },
  { unique: true, partialFilterExpression: { status: "active" } },
);

const VaultSecretEnvelopeSchema = new Schema(
  {
    _id: { type: String, required: true, immutable: true },
    envelope: { type: Schema.Types.Mixed, required: true },
  },
  { ...baseOptions, collection: "vault_secret_envelopes", timestamps: true },
);

const VaultAuditLogSchema = new Schema(
  {
    _id: { type: String, required: true, immutable: true },
    seq: { type: Number, required: true, unique: true, immutable: true },
    prevEntrySha256: { type: String, required: true, immutable: true },
    entrySha256: { type: String, required: true, immutable: true },
    hmacSha256: { type: String, required: true, immutable: true },
    occurredAt: { type: Date, required: true, immutable: true },
    actorOpId: { type: String, required: true, immutable: true },
    actorAuthMethod: { type: String, required: true, immutable: true },
    action: { type: String, required: true, immutable: true },
    provider: { type: String, required: true, immutable: true },
    connectionId: { type: String, default: null, immutable: true },
    credentialId: { type: String, default: null, immutable: true },
    tokenVersion: { type: Number, default: null, immutable: true },
    outcome: { type: String, enum: ["allow", "deny", "error"], required: true, immutable: true },
    reasonCode: { type: String, required: true, immutable: true },
    correlationId: { type: String, required: true, immutable: true },
  },
  { ...baseOptions, collection: "vault_audit_logs", timestamps: false },
);
VaultAuditLogSchema.index({ provider: 1, seq: -1 });

export const SourceModel = mongoose.models.Source || mongoose.model("Source", SourceSchema);
export const RawItemModel = mongoose.models.RawItem || mongoose.model("RawItem", RawItemSchema);
export const ArticleModel = mongoose.models.Article || mongoose.model("Article", ArticleSchema);
export const DedupClusterModel = mongoose.models.DedupCluster || mongoose.model("DedupCluster", DedupClusterSchema);
export const DedupRunModel = mongoose.models.DedupRun || mongoose.model("DedupRun", DedupRunSchema);
export const DailyPostModel = mongoose.models.DailyPost || mongoose.model("DailyPost", DailyPostSchema);
export const PipelineRunModel = mongoose.models.PipelineRun || mongoose.model("PipelineRun", PipelineRunSchema);
export const PipelineOperationCommandModel = mongoose.models.PipelineOperationCommand
  || mongoose.model("PipelineOperationCommand", PipelineOperationCommandSchema);
export const PipelineOperationAuditModel = mongoose.models.PipelineOperationAudit
  || mongoose.model("PipelineOperationAudit", PipelineOperationAuditSchema);
export const PipelineLogModel = mongoose.models.PipelineLog || mongoose.model("PipelineLog", PipelineLogSchema);
export const ScraperImprovementProposalModel = mongoose.models.ScraperImprovementProposal
  || mongoose.model("ScraperImprovementProposal", ScraperImprovementProposalSchema);
export const PostedNewsModel = mongoose.models.PostedNews || mongoose.model("PostedNews", PostedNewsSchema);
export const AiHarnessRunModel = mongoose.models.AiHarnessRun || mongoose.model("AiHarnessRun", AiHarnessRunSchema);
export const InternalAuthTokenModel = mongoose.models.InternalAuthToken || mongoose.model("InternalAuthToken", InternalAuthTokenSchema);
export const InternalAuthAttemptStateModel = mongoose.models.InternalAuthAttemptState
  || mongoose.model("InternalAuthAttemptState", InternalAuthAttemptStateSchema);
export const InternalAuthPasskeyModel = mongoose.models.InternalAuthPasskey
  || mongoose.model("InternalAuthPasskey", InternalAuthPasskeySchema);
export const InternalAuthPasskeyChallengeModel = mongoose.models.InternalAuthPasskeyChallenge
  || mongoose.model("InternalAuthPasskeyChallenge", InternalAuthPasskeyChallengeSchema);
export const RuntimeSecretModel = mongoose.models.RuntimeSecret || mongoose.model("RuntimeSecret", RuntimeSecretSchema);
export const XOAuthAttemptModel = mongoose.models.XOAuthAttempt || mongoose.model("XOAuthAttempt", XOAuthAttemptSchema);
export const XOAuthConnectionModel = mongoose.models.XOAuthConnection || mongoose.model("XOAuthConnection", XOAuthConnectionSchema);
export const NewsletterDocumentModel = mongoose.models.NewsletterDocument || mongoose.model("NewsletterDocument", NewsletterDocumentSchema);
export const LocalLlmPromptRunModel = mongoose.models.LocalLlmPromptRun || mongoose.model("LocalLlmPromptRun", LocalLlmPromptRunSchema);
export const LocalLlmChatSessionModel = mongoose.models.LocalLlmChatSession || mongoose.model("LocalLlmChatSession", LocalLlmChatSessionSchema);
export const CatalogVendorModel = mongoose.models.CatalogVendor || mongoose.model("CatalogVendor", CatalogVendorSchema);
export const CatalogCategoryModel = mongoose.models.CatalogCategory || mongoose.model("CatalogCategory", CatalogCategorySchema);
export const CatalogWarehouseModel = mongoose.models.CatalogWarehouse || mongoose.model("CatalogWarehouse", CatalogWarehouseSchema);
export const CatalogProductModel = mongoose.models.CatalogProduct || mongoose.model("CatalogProduct", CatalogProductSchema);
export const CatalogImportJobModel = mongoose.models.CatalogImportJob || mongoose.model("CatalogImportJob", CatalogImportJobSchema);
export const CatalogMigrationRunModel = mongoose.models.CatalogMigrationRun || mongoose.model("CatalogMigrationRun", CatalogMigrationRunSchema);
export const CatalogOutboxEventModel = mongoose.models.CatalogOutboxEvent || mongoose.model("CatalogOutboxEvent", CatalogOutboxEventSchema);
export const RuntimeLeaseModel = mongoose.models.RuntimeLease || mongoose.model("RuntimeLease", RuntimeLeaseSchema);
export const EventOutboxModel = mongoose.models.EventOutbox || mongoose.model("EventOutbox", EventOutboxSchema);
export const EventDeadLetterModel = mongoose.models.EventDeadLetter || mongoose.model("EventDeadLetter", EventDeadLetterSchema);
export const EventReplayAuditModel = mongoose.models.EventReplayAudit || mongoose.model("EventReplayAudit", EventReplayAuditSchema);
export const EventDispatchRunModel = mongoose.models.EventDispatchRun || mongoose.model("EventDispatchRun", EventDispatchRunSchema);
export const EventConsumerOffsetModel = mongoose.models.EventConsumerOffset || mongoose.model("EventConsumerOffset", EventConsumerOffsetSchema);
export const EventConsumerInboxModel = mongoose.models.EventConsumerInbox || mongoose.model("EventConsumerInbox", EventConsumerInboxSchema);
export const EventConsumerAuditModel = mongoose.models.EventConsumerAudit || mongoose.model("EventConsumerAudit", EventConsumerAuditSchema);
export const CpoSourceConfigModel = mongoose.models.CpoSourceConfig || mongoose.model("CpoSourceConfig", CpoSourceConfigSchema);
export const CpoRegistryModel = mongoose.models.CpoRegistry || mongoose.model("CpoRegistry", CpoRegistrySchema);
export const CpoPricingSnapshotModel = mongoose.models.CpoPricingSnapshot || mongoose.model("CpoPricingSnapshot", CpoPricingSnapshotSchema);
export const CpoPricingProductModel = mongoose.models.CpoPricingProduct || mongoose.model("CpoPricingProduct", CpoPricingProductSchema);
export const CpoPricingLineModel = mongoose.models.CpoPricingLine || mongoose.model("CpoPricingLine", CpoPricingLineSchema);
export const CpoPolicySnapshotModel = mongoose.models.CpoPolicySnapshot || mongoose.model("CpoPolicySnapshot", CpoPolicySnapshotSchema);
export const CpoPolicyClauseModel = mongoose.models.CpoPolicyClause || mongoose.model("CpoPolicyClause", CpoPolicyClauseSchema);
export const CpoReviewEventModel = mongoose.models.CpoReviewEvent || mongoose.model("CpoReviewEvent", CpoReviewEventSchema);
export const CpoPriceComparisonModel = mongoose.models.CpoPriceComparison || mongoose.model("CpoPriceComparison", CpoPriceComparisonSchema);
export const CpoComparisonLineModel = mongoose.models.CpoComparisonLine || mongoose.model("CpoComparisonLine", CpoComparisonLineSchema);
export const CpoNotificationModel = mongoose.models.CpoNotification || mongoose.model("CpoNotification", CpoNotificationSchema);
export const DataMigrationRunModel = mongoose.models.DataMigrationRun || mongoose.model("DataMigrationRun", DataMigrationRunSchema);
export const ChannelConfigModel = mongoose.models.ChannelConfig || mongoose.model("ChannelConfig", ChannelConfigSchema);
export const ChannelModeAuditModel = mongoose.models.ChannelModeAudit || mongoose.model("ChannelModeAudit", ChannelModeAuditSchema);
export const VaultCredentialModel = mongoose.models.VaultCredential || mongoose.model("VaultCredential", VaultCredentialSchema);
export const OAuthPkceAttemptModel = mongoose.models.OAuthPkceAttempt || mongoose.model("OAuthPkceAttempt", OAuthPkceAttemptSchema);
export const SocialConnectionModel = mongoose.models.SocialConnection || mongoose.model("SocialConnection", SocialConnectionSchema);
export const VaultTokenVersionModel = mongoose.models.VaultTokenVersion || mongoose.model("VaultTokenVersion", VaultTokenVersionSchema);
export const VaultSecretEnvelopeModel = mongoose.models.VaultSecretEnvelope || mongoose.model("VaultSecretEnvelope", VaultSecretEnvelopeSchema);
export const VaultAuditLogModel = mongoose.models.VaultAuditLog || mongoose.model("VaultAuditLog", VaultAuditLogSchema);
export const ShortsPublishReceiptModel =
  mongoose.models.ShortsPublishReceipt || mongoose.model("ShortsPublishReceipt", ShortsPublishReceiptSchema);

export const authoritativeMongoModels = [
  SourceModel,
  RawItemModel,
  ArticleModel,
  DedupClusterModel,
  DedupRunModel,
  DailyPostModel,
  PipelineRunModel,
  PipelineOperationCommandModel,
  PipelineOperationAuditModel,
  PipelineLogModel,
  ScraperImprovementProposalModel,
  PostedNewsModel,
  AiHarnessRunModel,
  InternalAuthTokenModel,
  InternalAuthAttemptStateModel,
  InternalAuthPasskeyModel,
  InternalAuthPasskeyChallengeModel,
  RuntimeSecretModel,
  XOAuthAttemptModel,
  XOAuthConnectionModel,
  NewsletterDocumentModel,
  LocalLlmPromptRunModel,
  LocalLlmChatSessionModel,
  CatalogVendorModel,
  CatalogCategoryModel,
  CatalogWarehouseModel,
  CatalogProductModel,
  CatalogImportJobModel,
  CatalogMigrationRunModel,
  CatalogOutboxEventModel,
  RuntimeLeaseModel,
  EventOutboxModel,
  EventDeadLetterModel,
  EventReplayAuditModel,
  EventDispatchRunModel,
  EventConsumerOffsetModel,
  EventConsumerInboxModel,
  EventConsumerAuditModel,
  CpoSourceConfigModel,
  CpoRegistryModel,
  CpoPricingSnapshotModel,
  CpoPricingProductModel,
  CpoPricingLineModel,
  CpoPolicySnapshotModel,
  CpoPolicyClauseModel,
  CpoReviewEventModel,
  CpoPriceComparisonModel,
  CpoComparisonLineModel,
  CpoNotificationModel,
  DataMigrationRunModel,
  ChannelConfigModel,
  ChannelModeAuditModel,
  VaultCredentialModel,
  OAuthPkceAttemptModel,
  SocialConnectionModel,
  VaultTokenVersionModel,
  VaultSecretEnvelopeModel,
  VaultAuditLogModel,
  ShortsPublishReceiptModel,
];
