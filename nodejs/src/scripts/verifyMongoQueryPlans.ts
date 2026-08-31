import {
  ArticleModel,
  CatalogOutboxEventModel,
  CatalogProductModel,
  CpoComparisonLineModel,
  CpoPriceComparisonModel,
  CpoPricingLineModel,
  EventOutboxModel,
  PipelineLogModel,
  PostedNewsModel,
  RawItemModel,
  SourceModel,
} from "../infrastructure/mongodb/models.js";
import { connectToDatabase, disconnectFromDatabase, pingDatabase } from "../infrastructure/mongodb/connection.js";

type PlanCheck = {
  name: string;
  collection: string;
  index: string;
  nReturned: number;
  totalKeysExamined: number;
  totalDocsExamined: number;
  usesIndexScan: boolean;
  hasCollectionScan: boolean;
  boundedScan: boolean;
};

function containsStage(value: unknown, stage: string): boolean {
  if (!value || typeof value !== "object") return false;
  if ((value as Record<string, unknown>).stage === stage) return true;
  return Object.values(value as Record<string, unknown>).some((item) => {
    if (Array.isArray(item)) return item.some((entry) => containsStage(entry, stage));
    return containsStage(item, stage);
  });
}

function summarize(name: string, collection: string, index: string, explanation: any): PlanCheck {
  const winningPlan = explanation?.queryPlanner?.winningPlan;
  const nReturned = Number(explanation?.executionStats?.nReturned || 0);
  const totalKeysExamined = Number(explanation?.executionStats?.totalKeysExamined || 0);
  const totalDocsExamined = Number(explanation?.executionStats?.totalDocsExamined || 0);
  const scanBudget = Math.max(100, nReturned * 20);
  return {
    name,
    collection,
    index,
    nReturned,
    totalKeysExamined,
    totalDocsExamined,
    usesIndexScan: containsStage(winningPlan, "IXSCAN"),
    hasCollectionScan: containsStage(winningPlan, "COLLSCAN"),
    boundedScan: totalKeysExamined <= scanBudget && totalDocsExamined <= scanBudget,
  };
}

async function main() {
  await connectToDatabase();
  const health = await pingDatabase();

  const articleStatus = (await ArticleModel.findOne({}, { status: 1 }).lean())?.status || "selected";
  const cpoKey = (await CpoPriceComparisonModel.findOne({}, { cpoKey: 1 }).lean())?.cpoKey || "zes";
  const comparisonId = (await CpoComparisonLineModel.findOne({}, { comparisonId: 1 }).lean())?.comparisonId || "missing";

  const explanations = await Promise.all([
    ArticleModel.collection.find({ status: articleStatus })
      .sort({ publishedAt: -1, _id: -1 })
      .hint("status_1_publishedAt_-1__id_-1")
      .limit(50)
      .explain("executionStats"),
    SourceModel.collection.find({ enabled: true })
      .sort({ priority: 1, _id: 1 })
      .hint("enabled_1_priority_1__id_1")
      .limit(100)
      .explain("executionStats"),
    EventOutboxModel.collection.find({ status: { $in: ["pending", "failed"] }, nextAttemptAt: { $lte: new Date() } })
      .sort({ nextAttemptAt: 1, createdAt: 1, eventId: 1 })
      .hint("status_1_nextAttemptAt_1_createdAt_1_eventId_1")
      .limit(100)
      .explain("executionStats"),
    CpoPriceComparisonModel.collection.find({ cpoKey })
      .sort({ createdAt: -1, id: 1 })
      .hint("cpoKey_1_createdAt_-1_id_1")
      .limit(100)
      .explain("executionStats"),
    CpoComparisonLineModel.collection.find({ comparisonId })
      .sort({ id: 1 })
      .hint("comparisonId_1_id_1")
      .limit(250)
      .explain("executionStats"),
    RawItemModel.collection.find({ runId: "query-plan-probe" })
      .sort({ _id: 1 })
      .hint("runId_1__id_1")
      .limit(250)
      .explain("executionStats"),
    PipelineLogModel.collection.find({ runId: "query-plan-probe" })
      .sort({ ts: -1 })
      .hint("runId_1_ts_-1")
      .limit(250)
      .explain("executionStats"),
    PostedNewsModel.collection.find({ status: "posted" })
      .sort({ createdAt: -1 })
      .hint("status_1_createdAt_-1")
      .limit(100)
      .explain("executionStats"),
    CpoPricingLineModel.collection.find({ pricingSnapshotId: "query-plan-probe" })
      .sort({ productId: 1, id: 1 })
      .hint("pricingSnapshotId_1_productId_1_id_1")
      .limit(250)
      .explain("executionStats"),
    CatalogProductModel.collection.find({ vendorCode: "query-plan-probe" })
      .sort({ priceCents: 1, id: 1 })
      .hint("vendorCode_1_priceCents_1_id_1")
      .limit(100)
      .explain("executionStats"),
    EventOutboxModel.collection.find({ status: { $in: ["pending", "processing", "failed"] } })
      .sort({ createdAt: 1 })
      .hint("status_1_createdAt_1")
      .limit(1)
      .explain("executionStats"),
    CatalogOutboxEventModel.collection.find({ "projection.status": { $in: ["pending", "processing", "failed"] } })
      .sort({ createdAt: 1 })
      .hint("projection.status_1_createdAt_1")
      .limit(1)
      .explain("executionStats"),
    CatalogOutboxEventModel.collection.find({ "broker.status": { $in: ["pending", "processing", "failed"] } })
      .sort({ createdAt: 1 })
      .hint("broker.status_1_createdAt_1")
      .limit(1)
      .explain("executionStats"),
  ]);

  const checks = [
    summarize("article_feed", "articles", "status_1_publishedAt_-1__id_-1", explanations[0]),
    summarize("enabled_sources", "sources", "enabled_1_priority_1__id_1", explanations[1]),
    summarize("outbox_due_claim", "event_outbox", "status_1_nextAttemptAt_1_createdAt_1_eventId_1", explanations[2]),
    summarize("cpo_comparison_history", "cpo_price_comparisons", "cpoKey_1_createdAt_-1_id_1", explanations[3]),
    summarize("cpo_comparison_lines", "cpo_comparison_lines", "comparisonId_1_id_1", explanations[4]),
    summarize("pipeline_raw_items", "raw_items", "runId_1__id_1", explanations[5]),
    summarize("pipeline_logs", "pipeline_logs", "runId_1_ts_-1", explanations[6]),
    summarize("posted_news_history", "posted_news", "status_1_createdAt_-1", explanations[7]),
    summarize("cpo_pricing_lines", "cpo_pricing_lines", "pricingSnapshotId_1_productId_1_id_1", explanations[8]),
    summarize("catalog_vendor_browse", "catalog_products", "vendorCode_1_priceCents_1_id_1", explanations[9]),
    summarize("event_outbox_oldest_undelivered", "event_outbox", "status_1_createdAt_1", explanations[10]),
    summarize("catalog_projection_oldest_undelivered", "catalog_outbox_events", "projection.status_1_createdAt_1", explanations[11]),
    summarize("catalog_broker_oldest_undelivered", "catalog_outbox_events", "broker.status_1_createdAt_1", explanations[12]),
  ];

  const failures = checks.filter((check) => !check.usesIndexScan || check.hasCollectionScan || !check.boundedScan);
  process.stdout.write(`${JSON.stringify({ health, checks, passed: failures.length === 0 }, null, 2)}\n`);
  if (failures.length > 0) {
    throw new Error(`MongoDB query plan guard failed: ${failures.map((item) => item.name).join(", ")}`);
  }
}

main()
  .catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.stack || error.message : String(error)}\n`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await disconnectFromDatabase();
  });
