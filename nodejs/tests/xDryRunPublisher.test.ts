import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NewsPublishingService, hitlPreparedPublishConfirmation } from "../src/services/newsPublishing/service.js";
import type { NewsPublishingRepositoryPort, PostedNewsRecord } from "../src/services/newsPublishing/ports.js";

const appJs = fs.readFileSync(path.resolve("public/dashboard/app.js"), "utf8");

function buildDryRunDeps() {
  let saved: PostedNewsRecord | null = null;
  const repo: NewsPublishingRepositoryPort = {
    getApprovedContext: vi.fn(async () => ({
      documentId: "doc-1",
      collectionId: "col-1",
      articleId: "64a000000000000000000001",
      language: "tr",
      title: "Elektrikli arac batarya yeniligi",
      summary: "Yeni LFP batarya menzili arttiriyor.",
      url: "https://electrek.co/2026/12/05/lfp-range",
      topic: "BATTERY",
      publishedAt: new Date("2026-12-05T10:00:00.000Z"),
      rawPayload: null,
    })),
    getReviewContext: vi.fn(async () => ({
      documentId: "doc-1",
      collectionId: "col-1",
      articleId: "64a000000000000000000001",
      language: "tr",
      title: "Elektrikli arac batarya yeniligi",
      summary: "Yeni LFP batarya menzili arttiriyor.",
      url: "https://electrek.co/2026/12/05/lfp-range",
      topic: "BATTERY",
      publishedAt: new Date("2026-12-05T10:00:00.000Z"),
      rawPayload: null,
    })),
    findByDedupeKey: vi.fn(async () => saved),
    findById: vi.fn(async () => saved),
    reserve: vi.fn(async (args) => {
      saved = {
        id: "posted_news_dryrun_1",
        dedupeKey: args.dedupeKey,
        newsletterDocumentId: args.context.documentId,
        collectionId: args.context.collectionId,
        articleId: args.context.articleId,
        language: args.context.language,
        sourceTitle: args.context.title,
        sourceUrl: args.context.url,
        rewrittenText: args.rewrite.text,
        contentHash: args.contentHash,
        mediaUrl: null,
        agentProvider: args.rewrite.provider,
        agentModel: args.rewrite.model,
        agentMode: args.rewrite.mode,
        status: args.status || "pending_approval",
        xPostId: null,
        xPostUrl: null,
        postedAt: null,
      };
      return { record: saved, created: true };
    }),
    activateForPublishing: vi.fn(async ({ id, humanApproval }) => {
      saved = { ...saved!, id, status: "posting", approvalHistory: [humanApproval] };
      return saved;
    }),
    reactivateFailed: vi.fn(async () => saved!),
    markPosted: vi.fn(async (_id, res) => {
      saved = { ...saved!, status: "posted", xPostId: res.tweetId, xPostUrl: res.url, postedAt: new Date(res.postedAt) };
      return saved;
    }),
    markDryRun: vi.fn(async (_id, receipt) => {
      saved = { ...saved!, status: "dry_run", xPostId: receipt.id, xPostUrl: null, postedAt: new Date(receipt.ts) };
      return saved;
    }),
    markFailed: vi.fn(async () => saved!),
    list: vi.fn(async () => ({ items: saved ? [saved] : [], total: saved ? 1 : 0 })),
  };

  const agent = {
    rewrite: vi.fn(async () => ({
      text: "LFP batarya verimliligi %18 artti https://electrek.co/2026/12/05/lfp-range",
      provider: "rule-based",
      model: "deterministic",
      mode: "text" as const,
      mediaUrl: null,
      audit: {},
    })),
  };

  return { repo, agent };
}

describe("X dry-run publisher adapter & dashboard DRY RUN badge", () => {
  beforeEach(() => {
    vi.resetModules();
    process.env.SKIP_DOTENV_LOAD = "true";
    process.env.PUBLISHER_MODE = "dry-run";
    process.env.PUBLISHER_LIVE_ENABLED = "false";
  });

  it("prepares X post preview in dry-run mode without requiring connected X OAuth credentials", async () => {
    const { repo, agent } = buildDryRunDeps();
    const disconnectedPreflight = vi.fn(async () => {
      const err = new Error("X OAuth2 account is not connected") as any;
      err.code = "x_oauth_not_connected";
      err.statusCode = 503;
      throw err;
    });
    const livePost = vi.fn(async () => {
      throw new Error("Live X network call must NEVER run in dry-run mode");
    });

    const service = new NewsPublishingService(repo, agent, { post: livePost }, {
      approval: { approveNewsItem: vi.fn(async () => undefined) },
      preflight: { check: disconnectedPreflight },
    });

    const prepared = await service.prepareNewsForApproval({
      documentId: "doc-1",
      collectionId: "col-1",
      articleId: "64a000000000000000000001",
      language: "tr",
    });

    expect(disconnectedPreflight).not.toHaveBeenCalled();
    expect((prepared as any).xPreflight.mode).toBe("dry-run");
    expect((prepared as any).xPreflight.dryRun).toBe(true);
    expect(prepared.preview.item.status).toBe("pending_approval");

    const confirmation = hitlPreparedPublishConfirmation({
      documentId: "doc-1",
      collectionId: "col-1",
      articleId: "64a000000000000000000001",
      language: "tr",
      postedNewsId: prepared.preview.item.id,
      contentHash: prepared.preview.item.contentHash,
    });
    const receipt = await service.approveAndPublishNews({
      documentId: "doc-1",
      collectionId: "col-1",
      articleId: "64a000000000000000000001",
      language: "tr",
      actor: "owner",
      postedNewsId: prepared.preview.item.id,
      confirmation,
    });

    expect(livePost).not.toHaveBeenCalled();
    expect(repo.markFailed).not.toHaveBeenCalled();
    expect(repo.markDryRun).toHaveBeenCalledTimes(1);
    expect((receipt as any).dryRun).toBe(true);
    expect((receipt as any).receipt?.mode).toBe("dry-run");
    expect((receipt as any).receipt?.posted).toBe(false);
    expect((receipt as any).publication?.item?.status).toBe("dry_run");

    // Re-running dry-run approval must return stored receipt idempotently without re-activating or failing
    const repeat = await service.approveAndPublishNews({
      documentId: "doc-1",
      collectionId: "col-1",
      articleId: "64a000000000000000000001",
      language: "tr",
      actor: "owner",
      postedNewsId: prepared.preview.item.id,
      confirmation,
    });
    expect(repo.activateForPublishing).toHaveBeenCalledTimes(1);
    expect(repo.markDryRun).toHaveBeenCalledTimes(1);
    expect((repeat as any).dryRun).toBe(true);
    expect((repeat as any).receipt?.id).toBe((receipt as any).receipt?.id);
  });

  it("renders a visible DRY RUN badge in dashboard X post preview markup", () => {
    expect(appJs).toMatch(/DRY RUN/);
  });
});
