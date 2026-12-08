import crypto from "node:crypto";
import { toArticleRecord } from "../infrastructure/mongodb/mappers.js";
import { ArticleModel, NewsletterDocumentModel } from "../infrastructure/mongodb/models.js";
import type {
  CitationReference,
  CitationValidation,
  JsonRecord,
  NewsletterCollection,
  NewsletterDocument,
  NewsletterNewsPublishingContext,
} from "../types/domain.js";
import { findSensitivePaths, redactSensitive } from "../utils/redact.js";
import { refineNewsletterVariant } from "./newsletterRefine.js";
import { generateArticleVariant } from "./articleVariants.js";
import { buildXPostText, postToX, XPublishError } from "./xPublisher.js";

const SUPPORTED_EDITOR_LANGUAGES = new Set(["en", "tr"]);
const VARIANT_POST_STATUSES = new Set(["draft", "preauth", "authorized", "posted"]);

type NewsletterStatus = NewsletterDocument["status"];

export class NewsletterDocumentError extends Error {}

export class NewsletterStore {
  private readonly revisions = new WeakMap<object, Date>();

  private scrubSecretsInDocument(doc: NewsletterDocument) {
    const hits = findSensitivePaths(doc);
    if (hits.length === 0) return;
    const scrubbed = redactSensitive(doc) as NewsletterDocument;
    // Mutate in-place so callers don't accidentally return/store secrets.
    for (const key of Object.keys(doc as any)) {
      delete (doc as any)[key];
    }
    Object.assign(doc as any, scrubbed);
  }

  private normalizeDocumentFromRecord(record: any): NewsletterDocument | null {
    const doc = record?.document && typeof record.document === "object"
      ? structuredClone(record.document) as NewsletterDocument
      : null;
    if (!doc || typeof doc !== "object") return null;

    const createdAtIso =
      record?.createdAt && record.createdAt instanceof Date ? record.createdAt.toISOString() : new Date().toISOString();
    const updatedAtIso =
      record?.updatedAt && record.updatedAt instanceof Date ? record.updatedAt.toISOString() : new Date().toISOString();

    (doc as any).id = String(record._id);
    (doc as any).post_date = String(record.postDate || (doc as any).post_date || "");
    (doc as any).daily_post_id = String(record.dailyPostId || (doc as any).daily_post_id || "");
    (doc as any).pipeline_run_id = String(record.pipelineRunId || (doc as any).pipeline_run_id || "");
    (doc as any).status = String(record.status || (doc as any).status || "draft");
    (doc as any).created_at = createdAtIso;
    (doc as any).updated_at = updatedAtIso;
    this.revisions.set(doc, record.updatedAt instanceof Date ? record.updatedAt : new Date(updatedAtIso));
    return doc;
  }

  private async persistDocument(doc: NewsletterDocument): Promise<void> {
    this.scrubSecretsInDocument(doc);
    const metadata = {
      postDate: String(doc.post_date || "").trim() || "unknown",
      dailyPostId: String(doc.daily_post_id || "").trim() || null,
      pipelineRunId: String(doc.pipeline_run_id || "").trim() || null,
      status: doc.status,
      document: doc,
    };
    const expectedUpdatedAt = this.revisions.get(doc);
    if (!expectedUpdatedAt) {
      try {
        const created = await NewsletterDocumentModel.create({ _id: doc.id, ...metadata });
        this.revisions.set(doc, created.get("updatedAt") as Date);
        return;
      } catch (error) {
        if (!(error && typeof error === "object" && "code" in error && Number((error as { code?: unknown }).code) === 11000)) throw error;
        throw new NewsletterDocumentError(`Newsletter document ${doc.id} was created concurrently; reload before editing.`);
      }
    }
    const updated = await NewsletterDocumentModel.findOneAndUpdate(
      { _id: doc.id, updatedAt: expectedUpdatedAt }, { $set: metadata }, { returnDocument: "after" },
    ).lean() as Record<string, unknown> | null;
    if (!updated) throw new NewsletterDocumentError(`Newsletter document ${doc.id} changed concurrently; reload before editing.`);
    this.revisions.set(doc, updated.updatedAt as Date);
  }

  private nowIso(): string {
    return new Date().toISOString();
  }

  private toLanguage(raw?: string | null): string {
    return (raw || "en").trim().toLowerCase() || "en";
  }

  private normalizeCitationId(raw?: string | null, index = 0): string {
    const candidate = String(raw || "").trim().toUpperCase();
    if (/^A\d+$/.test(candidate)) {
      return candidate;
    }
    return `A${index + 1}`;
  }

  private extractCitationIds(content: string): string[] {
    const matches = String(content || "").toUpperCase().match(/\[(A\d+)\]/g) ?? [];
    const normalized = matches.map((match) => match.replace(/[\[\]]/g, ""));
    return [...new Set(normalized)];
  }

  private ensureCitationCatalog(collection: JsonRecord): CitationReference[] {
    const existing = Array.isArray(collection.citation_catalog) ? collection.citation_catalog : [];
    const normalizedExisting = existing
      .map((item, idx) => ({
        citation_id: this.normalizeCitationId(String((item as any)?.citation_id || ""), idx),
        article_id: String((item as any)?.article_id || ""),
        url: String((item as any)?.url || ""),
        title: String((item as any)?.title || ""),
      }))
      .filter((item) => item.article_id && item.url);

    if (normalizedExisting.length) {
      collection.citation_catalog = normalizedExisting;
      return normalizedExisting;
    }

    const news = Array.isArray(collection.news) ? collection.news : [];
    const derived = news.map((item, idx) => ({
      citation_id: this.normalizeCitationId(String((item as any)?.citation_id || ""), idx),
      article_id: String((item as any)?.article_id || ""),
      url: String((item as any)?.url || ""),
      title: String((item as any)?.title || ""),
    }));
    collection.citation_catalog = derived;
    return derived;
  }

  private validateVariantCitations(collection: JsonRecord, variant: JsonRecord): CitationValidation {
    const catalog = this.ensureCitationCatalog(collection);
    const required = catalog.map((item) => item.citation_id);
    const markdown = String(variant.content_markdown || "");
    const text = String(variant.content_text || "");

    const tokenReferenced = new Set([
      ...this.extractCitationIds(markdown),
      ...this.extractCitationIds(text),
    ]);

    // Compatibility mode: if old drafts have no explicit citation tokens, infer references by URL.
    if (!tokenReferenced.size) {
      for (const item of catalog) {
        if (item.url && (markdown.includes(item.url) || text.includes(item.url))) {
          tokenReferenced.add(item.citation_id);
        }
      }
    }

    const referenced = [...tokenReferenced];
    const missing = required.filter((citation) => !tokenReferenced.has(citation));
    const orphan = referenced.filter((citation) => !required.includes(citation));
    const linkedRatio = required.length ? Number(((required.length - missing.length) / required.length).toFixed(4)) : 1;

    return {
      required_citations: required,
      referenced_citations: referenced,
      missing_citations: missing,
      orphan_citations: orphan,
      linked_ratio: linkedRatio,
      valid: missing.length === 0 && orphan.length === 0,
    };
  }

  private applyVariantCitationValidation(collection: JsonRecord, variant: JsonRecord): CitationValidation {
    const validation = this.validateVariantCitations(collection, variant);
    variant.citation_validation = validation;
    return validation;
  }

  private ensureDocumentCitationReadiness(doc: NewsletterDocument): void {
    for (const collection of doc.newsletter.news_collections as unknown as JsonRecord[]) {
      const variants = Array.isArray(collection.language_variants) ? collection.language_variants : [];
      if (!variants.length) {
        throw new NewsletterDocumentError(`Collection ${String(collection.collection_id || "unknown")} has no language variants`);
      }
      let hasValidVariant = false;
      for (const variant of variants as JsonRecord[]) {
        const validation = this.applyVariantCitationValidation(collection, variant);
        if (validation.valid) {
          hasValidVariant = true;
        }
      }
      if (!hasValidVariant) {
        throw new NewsletterDocumentError(
          `Collection ${String(collection.collection_id || "unknown")} is not citation-ready; add [A#] citations for all source articles`,
        );
      }
    }
  }

  private getStatus(doc: NewsletterDocument): NewsletterStatus {
    return doc.status;
  }

  private assertStatus(current: NewsletterStatus, allowed: NewsletterStatus[], action: string) {
    if (!allowed.includes(current)) {
      throw new NewsletterDocumentError(
        `Invalid transition for ${action}: current=${current}, allowed=${allowed.join(",")}`,
      );
    }
  }

  private audit(action: string, actor = "system", note?: string | null): JsonRecord {
    return { at: this.nowIso(), action, actor, note: note || undefined };
  }

  private normalizeNewsItem(news: JsonRecord, previous?: JsonRecord): JsonRecord {
    const approvalStatus = String(previous?.approval_status || news.approval_status || "pending") === "approved"
      ? "approved"
      : "pending";
    const xPostStatus = String(previous?.x_post_status || news.x_post_status || "not_posted");
    return {
      article_id: String(news.article_id || ""),
      citation_id: String(news.citation_id || ""),
      title: String(news.title || ""),
      url: String(news.url || ""),
      summary: String(news.summary || ""),
      topic: String(news.topic || "Other"),
      language: String(news.language || "unknown"),
      published_at: news.published_at || null,
      approval_status: approvalStatus,
      approved_at: approvalStatus === "approved" ? (previous?.approved_at || news.approved_at || null) : null,
      approved_by: approvalStatus === "approved" ? (previous?.approved_by || news.approved_by || null) : null,
      x_post_status: ["posting", "posted", "failed", "uncertain", "dry_run"].includes(xPostStatus) ? xPostStatus : "not_posted",
      posted_news_id: previous?.posted_news_id || news.posted_news_id || null,
    };
  }

  private ensureVariant(collection: JsonRecord, language: string): JsonRecord {
    const variants = Array.isArray(collection.language_variants) ? collection.language_variants : [];
    collection.language_variants = variants;
    let variant = variants.find((item) => String(item.language || "").toLowerCase() === language);
    if (!variant) {
      variant = {
        language,
        headline: "",
        content_markdown: "",
        content_text: "",
        tone: "neutral",
        context_level: "standard",
        post_status: "draft",
        approved_at: null,
        posted_at: null,
        updated_at: this.nowIso(),
        citation_validation: {
          required_citations: [],
          referenced_citations: [],
          missing_citations: [],
          orphan_citations: [],
          linked_ratio: 1,
          valid: true,
        },
      };
      variants.push(variant);
    }
    return variant;
  }

  private variantPostStatus(variant: JsonRecord, docStatus?: NewsletterStatus): "draft" | "preauth" | "authorized" | "posted" {
    const raw = String(variant.post_status || "").trim().toLowerCase();
    if (VARIANT_POST_STATUSES.has(raw)) {
      return raw as "draft" | "preauth" | "authorized" | "posted";
    }

    if (docStatus === "posted") return "posted";
    return "draft";
  }

  private setVariantPostStatus(
    variant: JsonRecord,
    status: "draft" | "preauth" | "authorized" | "posted",
    options?: { approvedAt?: string | null; postedAt?: string | null },
  ) {
    variant.post_status = status;
    if (status === "authorized") {
      variant.approved_at = options?.approvedAt ?? this.nowIso();
    } else if (status === "posted") {
      variant.posted_at = options?.postedAt ?? this.nowIso();
      variant.approved_at = options?.approvedAt ?? String(variant.approved_at || this.nowIso());
    } else {
      variant.approved_at = options?.approvedAt ?? null;
      variant.posted_at = options?.postedAt ?? null;
    }
  }

  private markVariantDraft(variant: JsonRecord) {
    this.setVariantPostStatus(variant, "draft");
  }

  private markVariantPreAuth(variant: JsonRecord) {
    this.setVariantPostStatus(variant, "preauth");
  }

  private ensureVersions(doc: NewsletterDocument): JsonRecord[] {
    if (!Array.isArray(doc.versions)) {
      doc.versions = [];
    }
    return doc.versions as JsonRecord[];
  }

  private appendVersion(
    doc: NewsletterDocument,
    collectionId: string,
    language: string,
    variant: JsonRecord,
    action: string,
    actor: string,
    note?: string,
  ) {
    const versions = this.ensureVersions(doc);
    versions.push({
      version_id: crypto.randomUUID(),
      at: this.nowIso(),
      collection_id: collectionId,
      language,
      headline: String(variant.headline || ""),
      content_markdown: String(variant.content_markdown || ""),
      content_text: String(variant.content_text || ""),
      tone: String(variant.tone || "neutral"),
      context_level: String(variant.context_level || "standard"),
      post_status: this.variantPostStatus(variant, doc.status),
      citation_validation: variant.citation_validation || null,
      action,
      actor,
      note,
    });

    if (versions.length > 500) {
      versions.splice(0, versions.length - 500);
    }
  }

  async listDocuments(
    status?: string,
    limit = 50,
    offset = 0,
    sortBy: "updated_at" | "post_date" | "created_at" = "updated_at",
    sortDir: "asc" | "desc" = "desc",
  ) {
    const filter: Record<string, unknown> = {};
    if (status) filter.status = status;
    const direction = sortDir === "asc" ? 1 : -1;
    const sort: Record<string, 1 | -1> = {};
    if (sortBy === "post_date") {
      sort.postDate = direction;
      sort.updatedAt = -1;
      sort._id = 1;
    } else if (sortBy === "created_at") {
      sort.createdAt = direction;
      sort._id = 1;
    } else {
      sort.updatedAt = direction;
      sort._id = 1;
    }
    const [records, total] = await Promise.all([
      NewsletterDocumentModel.find(filter).sort(sort).skip(offset).limit(limit).lean(),
      NewsletterDocumentModel.countDocuments(filter),
    ]);

    return {
      items: records
        .map((record) => this.normalizeDocumentFromRecord(record))
        .filter(Boolean) as NewsletterDocument[],
      total,
    };
  }

  async latestDocument() {
    return (await this.listDocuments(undefined, 1, 0, "updated_at", "desc")).items[0] || null;
  }

  async getDocument(documentId: string): Promise<NewsletterDocument | null> {
    const record = await NewsletterDocumentModel.findById(documentId).lean();
    return record ? this.normalizeDocumentFromRecord(record) : null;
  }

  async findPublishingContextForArticle(
    articleId: string,
    language: "tr",
  ): Promise<NewsletterNewsPublishingContext | null> {
    const record = await NewsletterDocumentModel.findOne({
      status: { $ne: "deleted" },
      "document.newsletter.news_collections.news.article_id": articleId,
    }).sort({ updatedAt: -1, _id: 1 }).lean();
    const doc = record ? this.normalizeDocumentFromRecord(record) : null;
    if (!doc) return null;

    for (const collection of doc.newsletter.news_collections || []) {
      const news = (collection.news || []).find((item) => String(item.article_id || "") === articleId);
      if (!news) continue;
      return {
        documentId: doc.id,
        collectionId: collection.collection_id,
        articleId,
        language,
        postDate: doc.post_date,
        documentStatus: doc.status,
        approvalStatus: String(news.approval_status || "pending") === "approved" ? "approved" : "pending",
        xPostStatus: ["posting", "posted", "failed", "uncertain", "dry_run"].includes(String(news.x_post_status || ""))
          ? news.x_post_status as NewsletterNewsPublishingContext["xPostStatus"]
          : "not_posted",
        postedNewsId: news.posted_news_id ? String(news.posted_news_id) : null,
        title: String(news.title || ""),
        summary: String(news.summary || ""),
      };
    }
    return null;
  }

  async findDocumentByDailyPostId(dailyPostId: string): Promise<NewsletterDocument | null> {
    const record = await NewsletterDocumentModel.findOne({ dailyPostId }).lean();
    return record ? this.normalizeDocumentFromRecord(record) : null;
  }

  async upsertPipelineDraft(args: {
    runId: string;
    postDate: string;
    dailyPostId: string;
    outputLanguage: string;
    headline: string;
    contentMarkdown: string;
    contentText: string;
    selectedNews: JsonRecord[];
    citationCatalog?: CitationReference[];
  }): Promise<NewsletterDocument> {
    const language = SUPPORTED_EDITOR_LANGUAGES.has(this.toLanguage(args.outputLanguage))
      ? this.toLanguage(args.outputLanguage)
      : "en";

    const collectionId = `collection-${args.postDate}`;
    const existing = await NewsletterDocumentModel.findOne({ $or: [{ dailyPostId: args.dailyPostId }, { postDate: args.postDate }] }).lean();
    let doc = existing ? this.normalizeDocumentFromRecord(existing) : null;

    if (!doc) {
      doc = {
        id: crypto.randomUUID(),
        post_date: args.postDate,
        daily_post_id: args.dailyPostId,
        pipeline_run_id: args.runId,
        status: "draft",
        created_at: this.nowIso(),
        updated_at: this.nowIso(),
        newsletter: {
          newsletter_id: `newsletter-${args.postDate}`,
          news_collections: [],
        },
        x_publish: {
          posted: false,
          tweet_id: null,
          url: null,
          posted_at: null,
          dedupe_key: null,
          correlation_id: null,
        },
        versions: [],
        audit: [],
      };
    }
    // Keep identifiers consistent even when we matched by post_date.
    doc.post_date = args.postDate;
    doc.daily_post_id = args.dailyPostId;

    const collections = doc.newsletter.news_collections;
    let collection: NewsletterCollection | undefined = collections.find((item) => item.collection_id === collectionId);
    if (!collection) {
      collection = { collection_id: collectionId, news: [], language_variants: [] };
      collections.push(collection);
    }

    const previousNewsByArticleId = new Map(
      collection.news.map((item) => [String(item.article_id || ""), item]),
    );
    collection.news = args.selectedNews.map((item) =>
      this.normalizeNewsItem(item, previousNewsByArticleId.get(String(item.article_id || ""))),
    );
    const derivedCatalog = collection.news.map((item, idx) => ({
      citation_id: this.normalizeCitationId(String(item.citation_id || ""), idx),
      article_id: String(item.article_id || ""),
      url: String(item.url || ""),
      title: String(item.title || ""),
    }));
    collection.citation_catalog = (args.citationCatalog && args.citationCatalog.length
      ? args.citationCatalog
      : derivedCatalog).map((item, idx) => ({
      citation_id: this.normalizeCitationId(item.citation_id, idx),
      article_id: String(item.article_id || ""),
      url: String(item.url || ""),
      title: String(item.title || ""),
    }));
    const variant = this.ensureVariant(collection as unknown as JsonRecord, language);
    Object.assign(variant, {
      language,
      headline: args.headline,
      content_markdown: args.contentMarkdown,
      content_text: args.contentText,
      updated_at: this.nowIso(),
    });
    this.markVariantPreAuth(variant);
    this.applyVariantCitationValidation(collection as unknown as JsonRecord, variant);

    this.appendVersion(doc, collectionId, language, variant, "pipeline_draft", "pipeline");

    doc.pipeline_run_id = args.runId;
    doc.status = "draft";
    doc.updated_at = this.nowIso();
    doc.audit.push(this.audit("draft_persisted_from_pipeline", "pipeline"));

    await this.persistDocument(doc);
    return doc;
  }

  async saveDraft(args: {
    documentId: string;
    collectionId: string;
    language: string;
    headline: string;
    contentMarkdown: string;
    contentText: string;
    tone: string;
    contextLevel: string;
    note?: string | null;
  }): Promise<NewsletterDocument> {
    const doc = await this.getDocument(args.documentId);
    if (!doc) {
      throw new NewsletterDocumentError("Newsletter document not found");
    }

    const status = this.getStatus(doc);
    if (["posted", "deleted"].includes(status)) {
      throw new NewsletterDocumentError(`Newsletter document in status '${status}' cannot be edited`);
    }

    const collection = doc.newsletter.news_collections.find((item) => item.collection_id === args.collectionId);
    if (!collection) {
      throw new NewsletterDocumentError(`Collection not found: ${args.collectionId}`);
    }

    const lang = this.toLanguage(args.language);
    if (!SUPPORTED_EDITOR_LANGUAGES.has(lang)) {
      throw new NewsletterDocumentError("Editor currently supports only en and tr");
    }

    const variant = this.ensureVariant(collection as unknown as JsonRecord, lang);
    Object.assign(variant, {
      language: lang,
      headline: args.headline.trim(),
      content_markdown: args.contentMarkdown.trim(),
      content_text: args.contentText.trim(),
      tone: (args.tone || "neutral").trim().toLowerCase(),
      context_level: (args.contextLevel || "standard").trim().toLowerCase(),
      updated_at: this.nowIso(),
    });
    this.markVariantDraft(variant);
    this.applyVariantCitationValidation(collection as unknown as JsonRecord, variant);

    this.appendVersion(doc, args.collectionId, lang, variant, "save_draft", "user", args.note || undefined);

    doc.status = "draft";
    doc.updated_at = this.nowIso();
    doc.audit.push(this.audit("draft_saved", "user", args.note));
    await this.persistDocument(doc);

    return doc;
  }

  async refineWithChatbot(args: {
    documentId: string;
    collectionId: string;
    sourceLanguage: string;
    targetLanguage: string;
    tone: string;
    contextLevel: string;
    userInstruction?: string | null;
  }): Promise<NewsletterDocument> {
    const doc = await this.getDocument(args.documentId);
    if (!doc) {
      throw new NewsletterDocumentError("Newsletter document not found");
    }

    const status = this.getStatus(doc);
    if (["posted", "deleted"].includes(status)) {
      throw new NewsletterDocumentError(`Newsletter document in status '${status}' cannot be refined`);
    }

    const collection = doc.newsletter.news_collections.find((item) => item.collection_id === args.collectionId);
    if (!collection) {
      throw new NewsletterDocumentError(`Collection not found: ${args.collectionId}`);
    }

    const src = this.toLanguage(args.sourceLanguage);
    const target = this.toLanguage(args.targetLanguage);
    if (!SUPPORTED_EDITOR_LANGUAGES.has(src) || !SUPPORTED_EDITOR_LANGUAGES.has(target)) {
      throw new NewsletterDocumentError("Chat editor currently supports only en and tr");
    }

    let variants = Array.isArray(collection.language_variants)
      ? (collection.language_variants as unknown as JsonRecord[])
      : [];
    // Legacy safety: some early/hand-edited docs may have draft fields on the collection root without language_variants.
    if (!variants.length) {
      const legacyHeadline = String((collection as any).headline || (collection as any).content_headline || "").trim();
      const legacyMarkdown = String((collection as any).content_markdown || (collection as any).contentMarkdown || "").trim();
      const legacyText = String((collection as any).content_text || (collection as any).contentText || "").trim();
      if (legacyHeadline || legacyMarkdown || legacyText) {
        const seeded = this.ensureVariant(collection as unknown as JsonRecord, src);
        Object.assign(seeded, {
          language: src,
          headline: legacyHeadline || (src === "tr" ? "Gunluk EV Bulteni" : "Daily EV Briefing"),
          content_markdown: legacyMarkdown || legacyText,
          content_text: legacyText || legacyMarkdown,
          updated_at: this.nowIso(),
        });
        this.markVariantPreAuth(seeded);
        variants = Array.isArray((collection as any).language_variants)
          ? ((collection as any).language_variants as unknown as JsonRecord[])
          : [seeded];
      }
    }
    const hasContent = (variant: JsonRecord) =>
      Boolean(
        String(variant.content_markdown || "").trim()
        || String(variant.content_text || "").trim()
        || String(variant.headline || "").trim(),
      );

    const sourceVariant = variants.find(
      (item) => String(item.language || "").toLowerCase() === src,
    )
      || variants.find(
        (item) => String(item.language || "").toLowerCase() === target && hasContent(item),
      )
      || variants.find((item) => hasContent(item))
      || variants[0];

    if (!sourceVariant) {
      throw new NewsletterDocumentError(`Source language variant not found: ${src}`);
    }
    const actualSourceLanguage = this.toLanguage(String(sourceVariant.language || src));

    const citationCatalog = this.ensureCitationCatalog(collection as unknown as JsonRecord);
    const newsItems = (Array.isArray(collection.news) ? collection.news : []).map((item, index) => ({
      article_id: String((item as JsonRecord).article_id || ""),
      citation_id: this.normalizeCitationId(String((item as JsonRecord).citation_id || ""), index),
      title: String((item as JsonRecord).title || ""),
      url: String((item as JsonRecord).url || ""),
      summary: String((item as JsonRecord).summary || ""),
    }));

    // Turkish context: when producing a Turkish newsletter, prefer Turkish per-article variants as the
    // ground truth so the final post stays both accurate and locally fluent.
    let sourceArticles = newsItems.map((item) => ({
      citation_id: item.citation_id,
      title: item.title,
      url: item.url,
      summary: item.summary,
    }));

    if (target === "tr" && actualSourceLanguage !== "tr") {
      const articleIds = newsItems.map((item) => item.article_id).filter(Boolean);
      if (articleIds.length) {
        const existing = await ArticleModel.find({ _id: { $in: articleIds }, "variants.language": "tr" })
          .select({ _id: 1, variants: 1 }).lean() as Array<Record<string, any>>;
        const byArticleId = new Map<string, { title: string; summary: string }>();
        for (const row of existing) {
          const variant = (Array.isArray(row.variants) ? row.variants : []).find((item: any) => item.language === "tr");
          if (variant) byArticleId.set(String(row._id), { title: String(variant.title), summary: String(variant.summary ?? "") });
        }

        const missing = articleIds.filter((id) => !byArticleId.has(id));
        if (missing.length) {
          const articles = await ArticleModel.find({ _id: { $in: missing } }).lean();
          for (const rawArticle of articles) {
            const article = toArticleRecord(rawArticle);
            try {
              const variant = await generateArticleVariant({
                article,
                sourceLanguage: actualSourceLanguage || String(article.language || "en"),
                targetLanguage: "tr",
                tone: args.tone,
                contextLevel: args.contextLevel,
              });
              const embedded = {
                sourceLanguage: actualSourceLanguage || String(article.language || "en"), language: "tr",
                tone: String(args.tone || "neutral"), contextLevel: String(args.contextLevel || "standard"),
                title: variant.output.title, summary: variant.output.summary, fullText: null, provider: variant.provider,
                request: redactSensitive(variant.request), response: redactSensitive(variant.response), updatedAt: new Date(),
              };
              const updated = await ArticleModel.updateOne(
                { _id: article.id, "variants.language": "tr" },
                { $set: Object.fromEntries(Object.entries(embedded).map(([key, value]) => [`variants.$.${key}`, value])) },
              );
              if (!updated.matchedCount) {
                await ArticleModel.updateOne(
                  { _id: article.id, "variants.language": { $ne: "tr" } },
                  { $push: { variants: { ...embedded, createdAt: new Date() } } },
                );
              }
              byArticleId.set(article.id, { title: variant.output.title, summary: variant.output.summary });
            } catch {
              // Best-effort: keep English summary if Turkish variant generation fails.
            }
          }
        }

        sourceArticles = newsItems.map((item) => {
          const variant = item.article_id ? byArticleId.get(item.article_id) : null;
          return {
            citation_id: item.citation_id,
            title: variant?.title || item.title,
            url: item.url,
            summary: variant?.summary || item.summary,
          };
        });
      }
    }
    const refined = await refineNewsletterVariant({
      sourceLanguage: actualSourceLanguage,
      targetLanguage: target,
      tone: args.tone,
      contextLevel: args.contextLevel,
      userInstruction: args.userInstruction,
      sourceHeadline: String(sourceVariant.headline || "").trim(),
      sourceMarkdown: String(sourceVariant.content_markdown || "").trim(),
      sourceText: String(sourceVariant.content_text || "").trim(),
      citationCatalog: citationCatalog as CitationReference[],
      sourceArticles,
    });

    const targetVariant = this.ensureVariant(collection as unknown as JsonRecord, target);
    Object.assign(targetVariant, {
      language: target,
      headline: refined.headline,
      content_markdown: refined.contentMarkdown,
      content_text: refined.contentText,
      tone: (args.tone || "neutral").toLowerCase(),
      context_level: (args.contextLevel || "standard").toLowerCase(),
      updated_at: this.nowIso(),
    });
    this.markVariantPreAuth(targetVariant);
    this.applyVariantCitationValidation(collection as unknown as JsonRecord, targetVariant);

    this.appendVersion(
      doc,
      args.collectionId,
      target,
      targetVariant,
      "chat_refine",
      "user",
      args.userInstruction
        ? `provider=${refined.provider} | source=${actualSourceLanguage}${actualSourceLanguage !== src ? ` | requested_source=${src}` : ""} | ${args.userInstruction}`
        : `provider=${refined.provider} | source=${actualSourceLanguage}${actualSourceLanguage !== src ? ` | requested_source=${src}` : ""}`,
    );

    doc.status = "draft";
    doc.updated_at = this.nowIso();
    doc.audit.push(
      this.audit(
        "chat_refine",
        "user",
        `${actualSourceLanguage}->${target}; provider=${refined.provider}${actualSourceLanguage !== src ? `; requested_source=${src}` : ""}`,
      ),
    );
    await this.persistDocument(doc);
    return doc;
  }

  async listVersions(args: {
    documentId: string;
    collectionId?: string;
    language?: string;
    limit?: number;
    offset?: number;
    sortDir?: "asc" | "desc";
  }) {
    const doc = await this.getDocument(args.documentId);
    if (!doc) {
      throw new NewsletterDocumentError("Newsletter document not found");
    }

    let versions = [...this.ensureVersions(doc)];
    if (args.collectionId) {
      versions = versions.filter((item) => item.collection_id === args.collectionId);
    }
    if (args.language) {
      versions = versions.filter((item) => String(item.language || "").toLowerCase() === this.toLanguage(args.language));
    }

    const dir = args.sortDir === "asc" ? 1 : -1;
    versions.sort((a, b) => {
      const primary = String(a.at || "").localeCompare(String(b.at || "")) * dir;
      if (primary !== 0) return primary;
      return String(a.version_id || "").localeCompare(String(b.version_id || ""));
    });
    const offset = Math.max(0, args.offset || 0);
    const limit = Math.max(1, Math.min(args.limit || 20, 500));

    return { items: versions.slice(offset, offset + limit), total: versions.length };
  }

  async rollbackToVersion(args: { documentId: string; versionId: string; note?: string | null }): Promise<NewsletterDocument> {
    const doc = await this.getDocument(args.documentId);
    if (!doc) {
      throw new NewsletterDocumentError("Newsletter document not found");
    }

    this.assertStatus(doc.status, ["draft", "authorized"], "rollback");

    const version = this.ensureVersions(doc).find((item) => String(item.version_id) === args.versionId);
    if (!version) {
      throw new NewsletterDocumentError(`Version not found: ${args.versionId}`);
    }

    const collectionId = String(version.collection_id || "");
    const language = this.toLanguage(String(version.language || "en"));

    const collection = doc.newsletter.news_collections.find((item) => item.collection_id === collectionId);
    if (!collection) {
      throw new NewsletterDocumentError(`Collection not found: ${collectionId}`);
    }

    const variant = this.ensureVariant(collection as unknown as JsonRecord, language);
    Object.assign(variant, {
      language,
      headline: String(version.headline || ""),
      content_markdown: String(version.content_markdown || ""),
      content_text: String(version.content_text || ""),
      tone: String(version.tone || "neutral"),
      context_level: String(version.context_level || "standard"),
      updated_at: this.nowIso(),
    });
    this.markVariantDraft(variant);
    this.applyVariantCitationValidation(collection as unknown as JsonRecord, variant);

    this.appendVersion(
      doc,
      collectionId,
      language,
      variant,
      "rollback",
      "user",
      args.note ? `${args.note} | rollback_from=${args.versionId}` : `rollback_from=${args.versionId}`,
    );

    doc.status = "draft";
    doc.updated_at = this.nowIso();
    doc.audit.push(this.audit("rollback", "user", args.note || `version_id=${args.versionId}`));

    await this.persistDocument(doc);
    return doc;
  }

  async authorize(
    documentId: string,
    note?: string | null,
    options?: { collectionId?: string; language?: string },
  ): Promise<NewsletterDocument> {
    const doc = await this.getDocument(documentId);
    if (!doc) {
      throw new NewsletterDocumentError("Newsletter document not found");
    }

    this.assertStatus(doc.status, ["draft", "authorized"], "authorize");
    this.ensureDocumentCitationReadiness(doc);

    const targetCollectionId = options?.collectionId ? String(options.collectionId) : null;
    const targetLanguage = options?.language ? this.toLanguage(options.language) : null;

    const targets: Array<{ collectionId: string; language: string; variant: JsonRecord; collection: JsonRecord }> = [];
    for (const collection of doc.newsletter.news_collections as unknown as JsonRecord[]) {
      const collectionId = String(collection.collection_id || "");
      if (targetCollectionId && collectionId !== targetCollectionId) continue;

      const variants = Array.isArray(collection.language_variants) ? (collection.language_variants as JsonRecord[]) : [];
      for (const variant of variants) {
        const lang = this.toLanguage(String(variant.language || "en"));
        if (targetLanguage && lang !== targetLanguage) continue;
        targets.push({ collectionId, language: lang, variant, collection });
      }
    }

    if (!targets.length) {
      if (targetCollectionId && targetLanguage) {
        throw new NewsletterDocumentError(`Language variant not found: ${targetCollectionId}/${targetLanguage}`);
      }
      throw new NewsletterDocumentError("No language variants found for authorization");
    }

    let authorizedCount = 0;
    for (const target of targets) {
      const validation = this.applyVariantCitationValidation(target.collection, target.variant);
      if (!validation.valid) {
        throw new NewsletterDocumentError(
          `Cannot authorize ${target.collectionId}/${target.language}: missing=${validation.missing_citations.join(",") || "none"} orphan=${validation.orphan_citations.join(",") || "none"}`,
        );
      }

      if (this.variantPostStatus(target.variant, doc.status) !== "posted") {
        this.setVariantPostStatus(target.variant, "authorized", { approvedAt: this.nowIso() });
        authorizedCount += 1;
      }
    }

    doc.status = "authorized";
    doc.updated_at = this.nowIso();
    if (targetCollectionId && targetLanguage) {
      doc.audit.push(
        this.audit(
          "status:authorized",
          "user",
          note ? `${note} | ${targetCollectionId}/${targetLanguage}` : `${targetCollectionId}/${targetLanguage}`,
        ),
      );
    } else if (authorizedCount > 0) {
      doc.audit.push(this.audit("status:authorized", "user", note ? `${note} | all_variants` : "all_variants"));
    } else {
      doc.audit.push(this.audit("citation_validation_checked", "system"));
    }
    await this.persistDocument(doc);
    return doc;
  }

  async markManualPosted(documentId: string, note?: string | null): Promise<NewsletterDocument> {
    const doc = await this.getDocument(documentId);
    if (!doc) {
      throw new NewsletterDocumentError("Newsletter document not found");
    }

    this.assertStatus(doc.status, ["draft", "authorized", "manual_posted"], "manual_posted");
    if (doc.status === "manual_posted") {
      return doc;
    }

    doc.status = "manual_posted";
    doc.updated_at = this.nowIso();
    doc.audit.push(this.audit("status:manual_posted", "user", note));
    await this.persistDocument(doc);
    return doc;
  }

  async markDeleted(documentId: string, note?: string | null): Promise<NewsletterDocument> {
    const doc = await this.getDocument(documentId);
    if (!doc) {
      throw new NewsletterDocumentError("Newsletter document not found");
    }

    this.assertStatus(doc.status, ["draft", "authorized", "manual_posted", "deleted"], "delete");
    if (doc.status === "deleted") {
      return doc;
    }

    doc.status = "deleted";
    doc.updated_at = this.nowIso();
    doc.newsletter.news_collections = [];
    doc.audit.push(this.audit("status:deleted", "user", note));
    await this.persistDocument(doc);
    return doc;
  }

  private publishDedupeKey(documentId: string, collectionId: string, language: string, postText: string) {
    const canonical = [documentId, collectionId, language.toLowerCase(), postText.trim()].join("|");
    return crypto.createHash("sha256").update(canonical).digest("hex");
  }

  async approveNewsItem(args: {
    documentId: string;
    collectionId: string;
    articleId: string;
    approved: boolean;
    actor?: string;
    note?: string | null;
  }): Promise<NewsletterDocument> {
    const doc = await this.getDocument(args.documentId);
    if (!doc) {
      throw new NewsletterDocumentError("Newsletter document not found");
    }
    if (doc.status === "deleted") {
      throw new NewsletterDocumentError("Deleted newsletter items cannot be approved");
    }

    const collection = doc.newsletter.news_collections.find((item) => item.collection_id === args.collectionId);
    if (!collection) {
      throw new NewsletterDocumentError(`Collection not found: ${args.collectionId}`);
    }
    const item = collection.news.find((news) => String(news.article_id || "") === args.articleId);
    if (!item) {
      throw new NewsletterDocumentError(`News item not found: ${args.articleId}`);
    }
    if (!args.approved && String(item.x_post_status || "") === "posted") {
      throw new NewsletterDocumentError("Posted news cannot be unapproved");
    }

    const approvedAt = args.approved ? this.nowIso() : null;
    item.approval_status = args.approved ? "approved" : "pending";
    item.approved_at = approvedAt;
    item.approved_by = args.approved ? String(args.actor || "user") : null;
    doc.updated_at = this.nowIso();
    doc.audit.push({
      ...this.audit(
        args.approved ? "news:approved" : "news:approval_revoked",
        String(args.actor || "user"),
        args.note,
      ),
      collection_id: args.collectionId,
      article_id: args.articleId,
    });
    await this.persistDocument(doc);
    return doc;
  }

  async markNewsXPostStatus(args: {
    documentId: string;
    collectionId: string;
    articleId: string;
    status: "not_posted" | "posting" | "posted" | "failed" | "uncertain" | "dry_run";
    postedNewsId?: string | null;
  }): Promise<void> {
    const doc = await this.getDocument(args.documentId);
    const collection = doc?.newsletter.news_collections.find((item) => item.collection_id === args.collectionId);
    const item = collection?.news.find((news) => String(news.article_id || "") === args.articleId);
    if (!doc || !collection || !item) return;

    item.x_post_status = args.status;
    item.posted_news_id = args.postedNewsId || item.posted_news_id || null;
    doc.updated_at = this.nowIso();
    await this.persistDocument(doc);
  }

  async postDocumentToX(args: {
    documentId: string;
    collectionId: string;
    language: string;
    note?: string | null;
  }): Promise<NewsletterDocument> {
    const doc = await this.getDocument(args.documentId);
    if (!doc) {
      throw new NewsletterDocumentError("Newsletter document not found");
    }

    if (!["authorized", "posted"].includes(doc.status)) {
      throw new NewsletterDocumentError("Newsletter must be authorized before posting to X");
    }

    const collection = doc.newsletter.news_collections.find((item) => item.collection_id === args.collectionId);
    if (!collection) {
      throw new NewsletterDocumentError(`Collection not found: ${args.collectionId}`);
    }

    const language = this.toLanguage(args.language || "tr");
    const variant = (collection.language_variants || []).find(
      (item) => String(item.language || "").toLowerCase() === language,
    );

    if (!variant) {
      throw new NewsletterDocumentError(`Language variant not found: ${language}`);
    }
    const validation = this.applyVariantCitationValidation(collection as unknown as JsonRecord, variant as unknown as JsonRecord);
    if (!validation.valid) {
      throw new NewsletterDocumentError(
        `Cannot post to X: citation validation failed (missing=${validation.missing_citations.join(",") || "none"} orphan=${validation.orphan_citations.join(",") || "none"})`,
      );
    }
    const variantStatus = this.variantPostStatus(variant as unknown as JsonRecord, doc.status);
    if (!["authorized", "posted"].includes(variantStatus)) {
      throw new NewsletterDocumentError(`Language variant must be authorized before posting to X (${language})`);
    }

    const postText = buildXPostText(String(variant.headline || ""), String(variant.content_text || ""), language);
    const dedupeKey = this.publishDedupeKey(doc.id, args.collectionId, language, postText);

    if (doc.status === "posted" && doc.x_publish?.posted) {
      const existingKey = String(doc.x_publish?.dedupe_key || "").trim();
      if (!existingKey || existingKey === dedupeKey) {
        return doc;
      }
      throw new NewsletterDocumentError(
        "Newsletter already posted with different content; save/edit as draft and re-authorize before reposting",
      );
    }

    let posted;
    try {
      posted = await postToX(postText);
    } catch (error) {
      if (error instanceof XPublishError) {
        throw new NewsletterDocumentError(error.message);
      }
      throw error;
    }

    doc.status = "posted";
    this.setVariantPostStatus(variant as unknown as JsonRecord, "posted", { postedAt: posted.postedAt });
    doc.updated_at = this.nowIso();
    doc.x_publish = {
      posted: true,
      tweet_id: posted.tweetId,
      url: posted.url,
      posted_at: posted.postedAt,
      dedupe_key: dedupeKey,
      correlation_id: crypto.randomUUID(),
    };
    doc.audit.push(
      this.audit(
        "status:posted",
        "system",
        args.note
          ? `${args.note} | dedupe_key=${doc.x_publish.dedupe_key} correlation_id=${doc.x_publish.correlation_id}`
          : `dedupe_key=${doc.x_publish.dedupe_key} correlation_id=${doc.x_publish.correlation_id}`,
      ),
    );

    await this.persistDocument(doc);
    return doc;
  }
}

let singleton: NewsletterStore | null = null;

export function newsletterStore() {
  if (!singleton) {
    singleton = new NewsletterStore();
  }
  return singleton;
}
