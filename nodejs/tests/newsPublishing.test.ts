import { describe, expect, it, vi } from "vitest";
import { XPublishError } from "../src/services/xPublisher.js";
import {
  extractMediaCandidate,
  NewsPublishingService,
  newsPublicationDedupeKey,
  parseAndValidateXPost,
  validatePublicImageUrl,
} from "../src/services/newsPublishing/index.js";
import type {
  ApprovedNewsContext,
  NewsPublishingRepositoryPort,
  PostedNewsRecord,
  XPostRewriteResult,
} from "../src/services/newsPublishing/index.js";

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
    xPostId: null,
    xPostUrl: null,
    postedAt: null,
    ...overrides,
  };
}

function repository(overrides: Partial<NewsPublishingRepositoryPort> = {}): NewsPublishingRepositoryPort {
  return {
    getApprovedContext: vi.fn(async () => context),
    findByDedupeKey: vi.fn(async () => null),
    reserve: vi.fn(async () => ({ record: record(), created: true })),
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
});

describe("X post agent guardrails", () => {
  it("accepts strict linked output and rejects missing links or PII", () => {
    expect(parseAndValidateXPost(JSON.stringify({ text: rewrite.text }), context.url)).toBe(rewrite.text);
    expect(() => parseAndValidateXPost('{"text":"No source"}', context.url)).toThrow(/source URL/i);
    expect(() => parseAndValidateXPost(
      JSON.stringify({ text: `Contact editor@example.com ${context.url}` }),
      context.url,
    )).toThrow(/PII/i);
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
