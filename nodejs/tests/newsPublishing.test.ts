import { describe, expect, it, vi } from "vitest";
import { XPublishError } from "../src/services/xPublishError.js";
import { containsPublishingSecret } from "../src/services/newsPublishing/guardrails.js";
import {
  hitlPublishConfirmation,
  hitlPreparedPublishConfirmation,
  NewsPublishingService,
  newsPublicationDedupeKey,
} from "../src/services/newsPublishing/service.js";
import { parseAndValidateXPost } from "../src/services/newsPublishing/validation.js";
import { extractMediaCandidate, validatePublicImageUrl } from "../src/services/newsPublishing/mediaGuardrails.js";
import { PostedNewsModel } from "../src/infrastructure/mongodb/models.js";
import type {
  ApprovedNewsContext,
  NewsPublishingRepositoryPort,
  PostedNewsRecord,
  XPostRewriteResult,
} from "../src/services/newsPublishing/ports.js";

const context: ApprovedNewsContext = {
  documentId: "doc-1",
  collectionId: "collection-1",
  articleId: "00000000000000000000002a",
  language: "en",
  title: "New EV platform",
  summary: "The automaker announced a more efficient EV platform.",
  url: "https://example.com/news/ev-platform",
  topic: "EV",
  publishedAt: new Date("2026-08-03T08:00:00.000Z"),
  rawPayload: null,
};

const rewrite: XPostRewriteResult = {
  text: "A more efficient EV platform is coming. https://example.com/news/ev-platform",
  provider: "openai",
  model: "vision-test",
  mode: "text",
  mediaUrl: null,
  audit: { decision: "allow" },
};

function record(overrides: Partial<PostedNewsRecord> = {}): PostedNewsRecord {
  return {
    id: "posted-1",
    dedupeKey: newsPublicationDedupeKey(context),
    newsletterDocumentId: context.documentId,
    collectionId: context.collectionId,
    articleId: context.articleId,
    language: context.language,
    sourceTitle: context.title,
    sourceUrl: context.url,
    rewrittenText: rewrite.text,
    mediaUrl: null,
    agentProvider: rewrite.provider,
    agentModel: rewrite.model,
    agentMode: rewrite.mode,
    status: "posting",
    contentHash: "content-hash-1",
    xPostId: null,
    xPostUrl: null,
    postedAt: null,
    ...overrides,
  };
}

function repository(overrides: Partial<NewsPublishingRepositoryPort> = {}): NewsPublishingRepositoryPort {
  return {
    getApprovedContext: vi.fn(async () => context),
    getReviewContext: vi.fn(async () => context),
    findByDedupeKey: vi.fn(async () => null),
    findById: vi.fn(async () => record({ status: "pending_approval", language: "tr" })),
    reserve: vi.fn(async () => ({ record: record(), created: true })),
    activateForPublishing: vi.fn(async () => record({ status: "posting" })),
    reactivateFailed: vi.fn(async () => record()),
    markPosted: vi.fn(async (_id, result) => record({
      status: "posted",
      xPostId: result.tweetId,
      xPostUrl: result.url,
      postedAt: new Date(result.postedAt),
    })),
    markFailed: vi.fn(async (_id, status) => record({ status })),
    list: vi.fn(async () => ({ items: [], total: 0 })),
    ...overrides,
  };
}

describe("NewsPublishingService", () => {
  it("allows multiple pending drafts while keeping real X post IDs unique", () => {
    const xPostIdIndex = PostedNewsModel.schema.indexes().find(([keys]) => keys.xPostId === 1);
    expect(xPostIdIndex).toBeDefined();
    expect(xPostIdIndex?.[1]).toMatchObject({
      unique: true,
      partialFilterExpression: { xPostId: { $type: "string" } },
    });
    expect(xPostIdIndex?.[1]).not.toHaveProperty("sparse");
  });

  it("rewrites, reserves, posts, and finalizes one approved news item", async () => {
    const repo = repository();
    const agent = { rewrite: vi.fn(async () => rewrite) };
    const publisher = { post: vi.fn(async () => ({
      tweetId: "x-42",
      url: "https://x.com/i/web/status/x-42",
      postedAt: "2026-08-03T09:00:00.000Z",
    })) };
    const service = new NewsPublishingService(repo, agent, publisher);

    const result = await service.publishApprovedNews(context);

    expect(result.item.status).toBe("posted");
    expect(agent.rewrite).toHaveBeenCalledOnce();
    expect(repo.reserve).toHaveBeenCalledWith(expect.objectContaining({
      dedupeKey: newsPublicationDedupeKey(context),
      context,
    }));
    expect(publisher.post).toHaveBeenCalledWith(rewrite.text);
    expect(repo.markPosted).toHaveBeenCalledOnce();
  });

  it("returns an existing posted row without another agent or X call", async () => {
    const existing = record({ status: "posted", xPostId: "x-existing" });
    const repo = repository({ findByDedupeKey: vi.fn(async () => existing) });
    const agent = { rewrite: vi.fn(async () => rewrite) };
    const publisher = { post: vi.fn() };
    const service = new NewsPublishingService(repo, agent, publisher as any);

    const result = await service.publishApprovedNews({ ...context, language: "tr" });

    expect(result.alreadyPosted).toBe(true);
    expect(agent.rewrite).not.toHaveBeenCalled();
    expect(publisher.post).not.toHaveBeenCalled();
  });

  it("marks ambiguous X failures uncertain and blocks blind retries", async () => {
    const repo = repository();
    const service = new NewsPublishingService(
      repo,
      { rewrite: vi.fn(async () => rewrite) },
      { post: vi.fn(async () => { throw new XPublishError("timeout", "uncertain"); }) },
    );

    await expect(service.publishApprovedNews(context)).rejects.toThrow(/uncertain/i);
    expect(repo.markFailed).toHaveBeenCalledWith("posted-1", "uncertain", "timeout");
  });

  it("uses one language-independent dedupe key per collection news item", () => {
    expect(newsPublicationDedupeKey({ ...context, language: "en" } as any)).toBe(
      newsPublicationDedupeKey({ ...context, language: "tr" } as any),
    );
  });

  it("prepares the exact Turkish X draft before HITL approval, then publishes that immutable reservation", async () => {
    const calls: string[] = [];
    const repo = repository();
    const publisher = { post: vi.fn(async () => {
      calls.push("publish");
      return { tweetId: "x-42", url: "https://x.com/ev_news_editorial/status/x-42", postedAt: "2026-08-03T09:00:00.000Z" };
    }) };
    const approval = { approveNewsItem: vi.fn(async () => { calls.push("approve"); }) };
    const preflight = { check: vi.fn(async () => {
      calls.push("preflight");
      return {
        connected: true as const,
        username: "ev_news_editorial",
        scopes: ["tweet.read", "users.read", "tweet.write", "offline.access"],
        accessTokenExpiresAt: "2026-08-03T12:00:00.000Z",
      };
    }) };
    const service = new NewsPublishingService(
      repo,
      { rewrite: vi.fn(async () => rewrite) },
      publisher,
      { approval, preflight, now: () => new Date("2026-08-03T08:59:00.000Z") },
    );
    const command = { ...context, language: "tr" };
    vi.mocked(repo.reserve).mockResolvedValue({
      record: record({ status: "pending_approval", language: "tr", contentHash: "content-hash-1" }),
      created: true,
    });
    const prepared = await service.prepareNewsForApproval(command);

    expect(calls).toEqual(["preflight"]);
    expect(approval.approveNewsItem).not.toHaveBeenCalled();
    expect(publisher.post).not.toHaveBeenCalled();
    expect(repo.reserve).toHaveBeenCalledWith(expect.objectContaining({
      status: "pending_approval",
      humanApproval: undefined,
    }));

    const preview = prepared.preview.item;
    const result = await service.approveAndPublishNews({
      ...command,
      actor: "editor-7",
      postedNewsId: preview.id,
      confirmation: hitlPreparedPublishConfirmation({
        ...command,
        postedNewsId: preview.id,
        contentHash: preview.contentHash,
      }),
    });

    expect(calls).toEqual(["preflight", "preflight", "approve", "publish"]);
    expect(approval.approveNewsItem).toHaveBeenCalledWith(expect.objectContaining({
      approved: true,
      actor: "editor-7",
    }));
    expect(repo.activateForPublishing).toHaveBeenCalledWith(expect.objectContaining({
      id: preview.id,
      humanApproval: expect.objectContaining({
        actor: "editor-7",
        account: "ev_news_editorial",
        action: "approve_and_publish_x",
      }),
    }));
    expect(result.publication.item.status).toBe("posted");
    expect(result.xPreflight.username).toBe("ev_news_editorial");
  });

  it("rejects invalid prepared-draft confirmation, non-Turkish content, and account mismatch before approval", async () => {
    const approval = { approveNewsItem: vi.fn(async () => {}) };
    const preflight = { check: vi.fn(async () => ({
      connected: true as const,
      username: "someone_else",
      scopes: ["tweet.write"],
      accessTokenExpiresAt: "2026-08-03T12:00:00.000Z",
    })) };
    const publisher = { post: vi.fn() };
    const service = new NewsPublishingService(
      repository(),
      { rewrite: vi.fn(async () => rewrite) },
      publisher as any,
      { approval, preflight },
    );
    const command = {
      ...context,
      language: "tr",
      actor: "editor-7",
      postedNewsId: "posted-1",
    };

    await expect(service.approveAndPublishNews({ ...command, confirmation: "wrong" }))
      .rejects.toThrow(/confirmation/i);
    await expect(service.approveAndPublishNews({
      ...command,
      language: "en",
      confirmation: hitlPreparedPublishConfirmation({
        ...command,
        language: "en",
        contentHash: "content-hash-1",
      }),
    })).rejects.toThrow(/Turkish/i);
    await expect(service.approveAndPublishNews({
      ...command,
      confirmation: hitlPreparedPublishConfirmation({ ...command, contentHash: "content-hash-1" }),
    })).rejects.toThrow(/ev_news_editorial/i);

    expect(approval.approveNewsItem).not.toHaveBeenCalled();
    expect(publisher.post).not.toHaveBeenCalled();
  });
});

describe("X post agent guardrails", () => {
  it("does not classify a long approved news URL slug as a secret", () => {
    const text = "Tesla Model 3 parts power a driverless tunnel vehicle. https://example.com/the-long-tesla-model-3-news-article-slug-with-many-segments/";
    expect(containsPublishingSecret(text)).toBe(false);
  });

  it("accepts strict linked output and rejects missing links or PII", () => {
    expect(parseAndValidateXPost(JSON.stringify({ text: rewrite.text }), context.url)).toBe(rewrite.text);
    expect(parseAndValidateXPost('{"text":"Kaynak bağlantısı olmadan mühendislik yorumu."}', context.url))
      .toBe("Kaynak bağlantısı olmadan mühendislik yorumu.");
    expect(() => parseAndValidateXPost(
      JSON.stringify({ text: `Contact editor@example.com ${context.url}` }),
      context.url,
    )).toThrow(/PII/i);
    expect(() => parseAndValidateXPost(
      JSON.stringify({ text: `Valid source ${context.url} https://unapproved.example/extra` }),
      context.url,
    )).toThrow(/only the exact approved source URL/i);
    expect(() => parseAndValidateXPost(
      JSON.stringify({ text: `Heyecan verici gelişme! Detaylar için ${context.url}` }),
      context.url,
    )).toThrow(/communication style/i);
    expect(() => parseAndValidateXPost(
      JSON.stringify({ text: `Platform 999 kW destekliyor. ${context.url}` }),
      context.url,
      `${context.title} ${context.summary}`,
    )).toThrow(/invented number/i);
    expect(() => parseAndValidateXPost(
      JSON.stringify({ text: "Bu sistemi gözlemleyen bir mühendis olarak sonucu doğruladım." }),
      context.url,
      `${context.title} ${context.summary}`,
    )).toThrow(/first-person/i);
  });

  it("extracts media metadata and rejects private or signed image URLs", async () => {
    expect(extractMediaCandidate(JSON.stringify({ enclosure: { image: "https://cdn.example.com/ev.jpg" } })))
      .toBe("https://cdn.example.com/ev.jpg");
    const publicLookup = vi.fn(async () => [{ address: "8.8.8.8", family: 4 }]) as any;
    const privateLookup = vi.fn(async () => [{ address: "127.0.0.1", family: 4 }]) as any;
    await expect(validatePublicImageUrl("https://cdn.example.com/ev.jpg", publicLookup))
      .resolves.toBe("https://cdn.example.com/ev.jpg");
    await expect(validatePublicImageUrl("https://cdn.example.com/ev.jpg", privateLookup)).resolves.toBeNull();
    await expect(validatePublicImageUrl("https://cdn.example.com/ev.jpg?access_token=secret", publicLookup))
      .resolves.toBeNull();
  });
});
