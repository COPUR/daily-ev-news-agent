import crypto from "node:crypto";
import { connectToDatabase, disconnectFromDatabase, pingDatabase } from "../infrastructure/mongodb/connection.js";
import {
  ArticleModel,
  authoritativeMongoModels,
  CpoComparisonLineModel,
  CpoNotificationModel,
  CpoPolicyClauseModel,
  CpoPolicySnapshotModel,
  CpoPriceComparisonModel,
  CpoPricingLineModel,
  CpoPricingProductModel,
  CpoPricingSnapshotModel,
  CpoReviewEventModel,
  DailyPostModel,
  DedupClusterModel,
  EventDeadLetterModel,
  EventOutboxModel,
  LocalLlmChatSessionModel,
  LocalLlmPromptRunModel,
  RawItemModel,
  SourceModel,
} from "../infrastructure/mongodb/models.js";
import { legacyLocalLlmOwnerFilter } from "../infrastructure/mongodb/localLlmOwnershipMigration.js";

type OrphanCheck = { name: string; count: number };

async function countOrphans(): Promise<OrphanCheck[]> {
  const checks: Array<[string, Promise<number>]> = [
    ["raw_items.sourceId", RawItemModel.countDocuments({ sourceId: { $nin: await SourceModel.distinct("_id") } })],
    ["articles.sourceId", ArticleModel.countDocuments({ sourceId: { $nin: await SourceModel.distinct("_id") } })],
    ["articles.rawItemId", ArticleModel.countDocuments({ rawItemId: { $ne: null, $nin: await RawItemModel.distinct("_id") } })],
    ["articles.clusterId", ArticleModel.countDocuments({ clusterId: { $ne: null, $nin: await DedupClusterModel.distinct("_id") } })],
    ["dedup_clusters.primaryArticleId", DedupClusterModel.countDocuments({ primaryArticleId: { $nin: await ArticleModel.distinct("_id") } })],
    ["daily_posts.items.articleId", DailyPostModel.countDocuments({ "items.articleId": { $nin: await ArticleModel.distinct("_id") } })],
    ["cpo_pricing_lines.productId", CpoPricingLineModel.countDocuments({ productId: { $nin: await CpoPricingProductModel.distinct("id") } })],
    ["cpo_policy_clauses.policySnapshotId", CpoPolicyClauseModel.countDocuments({ policySnapshotId: { $nin: await CpoPolicySnapshotModel.distinct("id") } })],
    ["cpo_review_events.pricingSnapshotId", CpoReviewEventModel.countDocuments({ pricingSnapshotId: { $nin: await CpoPricingSnapshotModel.distinct("id") } })],
    ["cpo_comparison_lines.comparisonId", CpoComparisonLineModel.countDocuments({ comparisonId: { $nin: await CpoPriceComparisonModel.distinct("id") } })],
    ["cpo_notifications.comparisonId", CpoNotificationModel.countDocuments({ comparisonId: { $nin: await CpoPriceComparisonModel.distinct("id") } })],
    ["event_dead_letters.eventId", EventDeadLetterModel.countDocuments({ eventId: { $nin: await EventOutboxModel.distinct("eventId") } })],
    ["local_llm_prompt_runs.ownerId", LocalLlmPromptRunModel.countDocuments(legacyLocalLlmOwnerFilter())],
    ["local_llm_chat_sessions.ownerId", LocalLlmChatSessionModel.countDocuments(legacyLocalLlmOwnerFilter())],
  ];
  return Promise.all(checks.map(async ([name, promise]) => ({ name, count: await promise })));
}

async function main() {
  await connectToDatabase();
  const [connection, collections, orphanChecks] = await Promise.all([
    pingDatabase(),
    Promise.all(authoritativeMongoModels.map(async (model) => ({ collection: model.collection.name, count: await model.estimatedDocumentCount(), indexes: (await model.listIndexes()).map((index) => index.name).sort() }))),
    countOrphans(),
  ]);
  const failures = orphanChecks.filter((check) => check.count > 0);
  const digest = crypto.createHash("sha256").update(JSON.stringify({ collections, orphanChecks })).digest("hex");
  const report = { ok: failures.length === 0, connection, collections: collections.sort((a, b) => a.collection.localeCompare(b.collection)), orphanChecks, sha256: digest };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  await disconnectFromDatabase();
  if (failures.length) process.exitCode = 2;
}

main().catch(async (error) => {
  process.stderr.write(`mongo:reconcile failed: ${error instanceof Error ? error.message : String(error)}\n`);
  await disconnectFromDatabase().catch(() => undefined);
  process.exitCode = 1;
});
