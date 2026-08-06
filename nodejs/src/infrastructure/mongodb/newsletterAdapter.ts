import type { ArticleRecord } from "../../domain/persistence.js";
import { toArticleRecord } from "./mappers.js";
import { ArticleModel, PipelineLogModel, PipelineRunModel } from "./models.js";
import { redactSensitive } from "../../utils/redact.js";
import type { NewsletterArticleVariantPort, NewsletterRunLogPort } from "../../services/newsletter/ports.js";

export class NewsletterMongooseAdapter implements NewsletterArticleVariantPort, NewsletterRunLogPort {
  async findArticlesByIds(articleIds: string[]): Promise<ArticleRecord[]> {
    if (!articleIds.length) return [];
    const rows = await ArticleModel.find({ _id: { $in: articleIds } }).lean();
    return rows.map(toArticleRecord);
  }

  async upsertTurkishVariant(args: {
    article: ArticleRecord;
    sourceLanguage: string;
    tone: string;
    contextLevel: string;
    title: string;
    summary: string;
    provider: string;
    request: unknown;
    response: unknown;
  }): Promise<void> {
    const now = new Date();
    const variant = {
      sourceLanguage: args.sourceLanguage,
      language: "tr",
      tone: args.tone,
      contextLevel: args.contextLevel,
      title: args.title,
      summary: args.summary,
      fullText: null,
      provider: args.provider,
      request: redactSensitive(args.request),
      response: redactSensitive(args.response),
      updatedAt: now,
    };
    const updated = await ArticleModel.updateOne(
      { _id: args.article.id, "variants.language": "tr" },
      { $set: Object.fromEntries(Object.entries(variant).map(([key, value]) => [`variants.$.${key}`, value])) },
    );
    if (updated.matchedCount) return;

    const inserted = await ArticleModel.updateOne(
      { _id: args.article.id, "variants.language": { $ne: "tr" } },
      { $push: { variants: { ...variant, createdAt: now } } },
    );
    if (inserted.matchedCount !== 1) {
      throw new Error(`Article ${args.article.id} was not found or its Turkish variant changed concurrently.`);
    }
  }

  async runExists(runId: string): Promise<boolean> {
    if (!runId) return false;
    return Boolean(await PipelineRunModel.exists({ _id: runId }));
  }

  async appendLog(args: {
    runId: string;
    level: "info" | "warning" | "error";
    step: string;
    message: string;
    payload?: unknown;
  }): Promise<void> {
    if (!args.runId) return;
    await PipelineLogModel.create({
      runId: args.runId,
      level: args.level,
      step: args.step,
      message: String(redactSensitive(args.message)),
      payload: args.payload == null ? null : redactSensitive(args.payload),
    });
  }
}
