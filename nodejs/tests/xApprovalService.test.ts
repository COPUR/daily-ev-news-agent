import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { XApprovalRepositoryPort } from "../src/services/xApproval/ports.js";
import { XPublishError } from "../src/services/xPublishError.js";
import {
  XApprovalService,
  XApprovalValidationError,
  xApprovalConfirmationPhrase,
  xApprovalPublishConfirmationPhrase,
} from "../src/services/xApproval/service.js";
import type { XApprovalCandidate, XApprovalDraft } from "../src/services/xApproval/types.js";

const now = new Date("2026-08-08T14:48:00.000Z");
const rewrittenText = "Tesla parçaları yeni tünel aracına güç veriyor. https://example.com/tesla-tunnel-vehicle";
const candidate: XApprovalCandidate = {
  articleId: "6a76dbc02ddfad953f72af1e",
  title: "Tesla parts power a new tunnel vehicle",
  summary: "The vehicle uses Tesla batteries and drive units.",
  fullText: "The tunnel vehicle combines battery, drive-unit, and autonomous-control systems.",
  extractedFacts: { components: ["battery", "drive unit"] },
  entities: { companies: ["Tesla"] },
  url: "https://example.com/tesla-tunnel-vehicle",
  topic: "AV",
  publishedAt: new Date("2026-08-08T06:08:55.000Z"),
};

function draft(overrides: Partial<XApprovalDraft> = {}): XApprovalDraft {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    articleId: candidate.articleId,
    language: "tr",
    sourceTitle: candidate.title,
    sourceUrl: candidate.url,
    sourcePublishedAt: candidate.publishedAt.toISOString(),
    rewrittenText,
    mediaUrl: null,
    agentProvider: "local",
    agentModel: "qwen3.8:latest",
    agentMode: "text",
    contentHash: createHash("sha256").update(rewrittenText).digest("hex"),
    status: "pending_approval",
    xPostId: null,
    xPostUrl: null,
    postedAt: null,
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
    ...overrides,
  };
}

function repository(overrides: Partial<XApprovalRepositoryPort> = {}): XApprovalRepositoryPort {
  return {
    findTeslaCandidates: vi.fn(async () => [candidate]),
    findByArticle: vi.fn(async () => null),
    createPendingDraft: vi.fn(async () => ({ draft: draft(), created: true })),
    listDrafts: vi.fn(async () => [draft()]),
    findById: vi.fn(async () => draft()),
    decide: vi.fn(async (input) => draft({ status: input.decision === "approve" ? "approved" : "rejected" })),
    activateForPublishing: vi.fn(async () => draft({ status: "posting" })),
    markPosted: vi.fn(async (_id, result) => draft({
      status: "posted",
      xPostId: result.tweetId,
      xPostUrl: result.url,
      postedAt: result.postedAt,
    })),
    markFailed: vi.fn(async (_id, status) => draft({ status })),
    ...overrides,
  };
}

describe("XApprovalService", () => {
  it("prepares bounded pending drafts sequentially with the guarded rewrite port", async () => {
    const repo = repository();
    const agent = { rewrite: vi.fn(async () => ({
      text: draft().rewrittenText,
      provider: "local",
      model: "qwen3.8:latest",
      mode: "text" as const,
      mediaUrl: null,
      audit: { decision: "allow" },
    })) };
    const service = new XApprovalService(repo, agent, () => now);

    const result = await service.prepare({ hours: 21, maxItems: 3, language: "tr" });

    expect(result).toMatchObject({ candidateCount: 1, createdCount: 1, failedCount: 0 });
    expect(agent.rewrite).toHaveBeenCalledWith(expect.objectContaining({ language: "tr", articleId: candidate.articleId }));
    expect(repo.createPendingDraft).toHaveBeenCalledWith(expect.objectContaining({ requestedBy: "mcp-local-operator" }));
  });

  it("reuses an existing article draft without another model call", async () => {
    const repo = repository({ findByArticle: vi.fn(async () => draft()) });
    const agent = { rewrite: vi.fn() };
    const service = new XApprovalService(repo, agent as any, () => now);

    const result = await service.prepare({ hours: 21 });

    expect(result.existingCount).toBe(1);
    expect(agent.rewrite).not.toHaveBeenCalled();
  });

  it("honors request cancellation before model work or draft persistence", async () => {
    const controller = new AbortController();
    const repo = repository();
    const agent = { rewrite: vi.fn() };
    const service = new XApprovalService(repo, agent as any, () => now);
    controller.abort();

    await expect(service.prepare(
      { hours: 21, maxItems: 1, language: "tr" },
      undefined,
      { signal: controller.signal },
    )).rejects.toThrow(/cancelled/i);
    expect(repo.findTeslaCandidates).not.toHaveBeenCalled();
    expect(agent.rewrite).not.toHaveBeenCalled();
    expect(repo.createPendingDraft).not.toHaveBeenCalled();
  });

  it("requires the exact human confirmation phrase before changing approval state", async () => {
    const repo = repository();
    const service = new XApprovalService(repo, { rewrite: vi.fn() } as any, () => now);
    const pending = draft();

    await expect(service.decide({
      draftId: pending.id,
      decision: "approve",
      reviewer: "local-reviewer",
      confirmation: "APPROVE wrong-id",
    })).rejects.toBeInstanceOf(XApprovalValidationError);

    const approved = await service.decide({
      draftId: pending.id,
      decision: "approve",
      reviewer: "local-reviewer",
      confirmation: xApprovalConfirmationPhrase(pending, "approve"),
    });
    expect(approved.status).toBe("approved");
    expect(repo.decide).toHaveBeenCalledWith(expect.objectContaining({
      decision: "approve",
      reviewer: "local-reviewer",
      confirmationSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    }));
  });

  it("publishes only an approved immutable draft after exact action-time confirmation", async () => {
    const approved = draft({ status: "approved" });
    const repo = repository({ findById: vi.fn(async () => approved) });
    const publishing = {
      preflight: vi.fn(async () => ({
        connected: true as const,
        username: "ev_news_editorial",
        scopes: ["tweet.read", "users.read", "tweet.write", "offline.access"],
        accessTokenExpiresAt: "2026-08-08T16:48:00.000Z",
      })),
      post: vi.fn(async () => ({
        tweetId: "1900000000000000000",
        url: "https://x.com/ev_news_editorial/status/1900000000000000000",
        postedAt: now.toISOString(),
      })),
    };
    const service = new XApprovalService(repo, { rewrite: vi.fn() } as any, () => now, publishing);

    await expect(service.publish({
      draftId: approved.id,
      actor: "local-human-reviewer",
      confirmation: "PUBLISH_X|wrong",
    })).rejects.toBeInstanceOf(XApprovalValidationError);
    expect(publishing.preflight).not.toHaveBeenCalled();

    const result = await service.publish({
      draftId: approved.id,
      actor: "local-human-reviewer",
      confirmation: xApprovalPublishConfirmationPhrase(approved),
    });

    expect(result).toMatchObject({ alreadyPosted: false, draft: { status: "posted" } });
    expect(publishing.preflight).toHaveBeenCalledOnce();
    expect(publishing.post).toHaveBeenCalledWith(approved.rewrittenText);
    expect(repo.activateForPublishing).toHaveBeenCalledWith(expect.objectContaining({
      id: approved.id,
      contentHash: approved.contentHash,
      account: "ev_news_editorial",
      confirmationSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    }));
  });

  it("blocks pending drafts and persists uncertain provider outcomes without retrying", async () => {
    const pendingDraft = draft();
    const repo = repository({ findById: vi.fn(async () => pendingDraft) });
    const publishing = {
      preflight: vi.fn(),
      post: vi.fn(),
    };
    const service = new XApprovalService(repo, { rewrite: vi.fn() } as any, () => now, publishing as any);

    await expect(service.publish({
      draftId: pendingDraft.id,
      actor: "local-human-reviewer",
      confirmation: xApprovalPublishConfirmationPhrase(pendingDraft),
    })).rejects.toThrow(/must be approved/i);
    expect(publishing.post).not.toHaveBeenCalled();

    const approved = draft({ status: "approved" });
    (repo.findById as ReturnType<typeof vi.fn>).mockResolvedValue(approved);
    publishing.preflight.mockResolvedValue({
      connected: true,
      username: "ev_news_editorial",
      scopes: ["tweet.read", "users.read", "tweet.write", "offline.access"],
      accessTokenExpiresAt: "2026-08-08T16:48:00.000Z",
    });
    publishing.post.mockRejectedValue(new XPublishError("provider timeout", "uncertain"));

    await expect(service.publish({
      draftId: approved.id,
      actor: "local-human-reviewer",
      confirmation: xApprovalPublishConfirmationPhrase(approved),
    })).rejects.toThrow(/uncertain/i);
    expect(repo.markFailed).toHaveBeenCalledWith(approved.id, "uncertain", "provider timeout", now);
  });

  it("fails closed when OAuth preflight resolves to the wrong X account", async () => {
    const approved = draft({ status: "approved" });
    const repo = repository({ findById: vi.fn(async () => approved) });
    const publishing = {
      preflight: vi.fn(async () => ({
        connected: true as const,
        username: "another-account",
        scopes: ["tweet.read", "users.read", "tweet.write", "offline.access"],
        accessTokenExpiresAt: "2026-08-08T16:48:00.000Z",
      })),
      post: vi.fn(),
    };
    const service = new XApprovalService(repo, { rewrite: vi.fn() } as any, () => now, publishing);

    await expect(service.publish({
      draftId: approved.id,
      actor: "local-human-reviewer",
      confirmation: xApprovalPublishConfirmationPhrase(approved),
    })).rejects.toThrow(/@ev_news_editorial/i);
    expect(repo.activateForPublishing).not.toHaveBeenCalled();
    expect(publishing.post).not.toHaveBeenCalled();
  });
});
