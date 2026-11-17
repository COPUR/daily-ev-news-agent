import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import {
  CreateMessageRequestSchema,
  ElicitRequestSchema,
  LoggingMessageNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createEditorialHitlMcpServer } from "../src/editorialMcp/editorialHitlMcp.js";
import { EDITORIAL_MCP_SAMPLING_MAX_TOKENS } from "../src/editorialMcp/editorialSamplingRewriteAgent.js";
import type { XApprovalRepositoryPort } from "../src/services/xApproval/ports.js";
import { XApprovalService } from "../src/services/xApproval/service.js";
import type { XApprovalCandidate, XApprovalDraft } from "../src/services/xApproval/types.js";

const rewrittenText = "Tesla parçaları yeni tünel aracına güç veriyor. https://example.com/tesla";
const pending: XApprovalDraft = {
  id: "11111111-1111-4111-8111-111111111111",
  articleId: "6a76dbc02ddfad953f72af1e",
  language: "tr",
  sourceTitle: "Tesla parts power a tunnel vehicle",
  sourceUrl: "https://example.com/tesla",
  sourcePublishedAt: "2026-08-08T06:08:55.000Z",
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
  createdAt: "2026-08-08T14:48:00.000Z",
  updatedAt: "2026-08-08T14:48:00.000Z",
};

const candidate: XApprovalCandidate = {
  articleId: pending.articleId,
  title: pending.sourceTitle,
  summary: "The vehicle combines Tesla batteries and drive units.",
  fullText: "The source confirms the battery and drive-unit integration.",
  extractedFacts: { components: ["battery", "drive unit"] },
  entities: { companies: ["Tesla"] },
  url: pending.sourceUrl,
  topic: "EV engineering",
  publishedAt: new Date(String(pending.sourcePublishedAt)),
};

function repository(overrides: Partial<XApprovalRepositoryPort> = {}): XApprovalRepositoryPort {
  return {
    findTeslaCandidates: vi.fn(async () => []),
    findByArticle: vi.fn(async () => null),
    createPendingDraft: vi.fn(),
    listDrafts: vi.fn(async () => [pending]),
    findById: vi.fn(async () => pending),
    decide: vi.fn(async (input) => ({ ...pending, status: input.decision === "approve" ? "approved" : "rejected" })),
    activateForPublishing: vi.fn(async () => ({ ...pending, status: "posting" })),
    markPosted: vi.fn(async (_id, result) => ({
      ...pending,
      status: "posted",
      xPostId: result.tweetId,
      xPostUrl: result.url,
      postedAt: result.postedAt,
    })),
    markFailed: vi.fn(async (_id, status) => ({ ...pending, status })),
    ...overrides,
  };
}

describe("Editorial HITL MCP", () => {
  const closes: Array<() => Promise<void>> = [];
  afterEach(async () => {
    vi.useRealTimers();
    await Promise.all(closes.splice(0).map((close) => close()));
  });

  async function connected(options: { draft?: XApprovalDraft; elicitation?: "review" | "publish" } = {}) {
    const repo = repository();
    const selected = options.draft ?? pending;
    (repo.findById as ReturnType<typeof vi.fn>).mockResolvedValue(selected);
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
        postedAt: "2026-08-08T14:48:00.000Z",
      })),
    };
    const service = new XApprovalService(
      repo,
      { rewrite: vi.fn() } as any,
      () => new Date("2026-08-08T14:48:00.000Z"),
      publishing,
    );
    const server = createEditorialHitlMcpServer(service);
    const client = new Client({ name: "editorial-hitl-test", version: "1.0.0" }, {
      capabilities: { elicitation: { form: {} } },
    });
    const logs: unknown[] = [];
    client.setNotificationHandler(LoggingMessageNotificationSchema, (notification) => {
      logs.push(notification.params.data);
    });
    client.setRequestHandler(ElicitRequestSchema, async (request) => {
      expect(request.params.mode).toBe("form");
      const isPublish = options.elicitation === "publish";
      expect(request.params.message).toMatch(isPublish ? /Final X publication confirmation/i : /Human review required/i);
      return {
        action: "accept" as const,
        content: isPublish ? {
          actor: "human-publisher",
          confirmation: `PUBLISH_X|${selected.id}|${selected.contentHash}|@ev_news_editorial`,
        } : {
          reviewer: "human-reviewer",
          decision: "approve",
          confirmation: `APPROVE ${pending.id}`,
          note: "Reviewed against the source.",
        },
      };
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    closes.push(async () => { await client.close(); await server.close(); });
    return { client, repo, publishing, logs };
  }

  it("exposes bounded preparation, review, and action-time publication tools", async () => {
    const { client } = await connected();
    const tools = await client.listTools();

    expect(tools.tools.map((tool) => tool.name)).toEqual([
      "list_tesla_x_approval_queue",
      "prepare_tesla_x_drafts",
      "review_tesla_x_draft",
      "publish_tesla_x_draft",
    ]);
    expect(tools.tools.find((tool) => tool.name === "list_tesla_x_approval_queue")?.annotations?.readOnlyHint).toBe(true);
    expect(tools.tools.find((tool) => tool.name === "prepare_tesla_x_drafts")?.annotations?.readOnlyHint).toBe(false);
    expect(tools.tools.find((tool) => tool.name === "publish_tesla_x_draft")?.annotations?.destructiveHint).toBe(true);
    expect(client.getInstructions()).toMatch(/form elicitation/i);
    expect(client.getServerCapabilities()?.logging).toEqual({});
  });

  it("changes approval only after the client supplies a human elicitation response", async () => {
    const { client, repo, logs } = await connected();
    const progress: number[] = [];

    const result = await client.callTool(
      { name: "review_tesla_x_draft", arguments: { draftId: pending.id } },
      undefined,
      { onprogress: (update) => progress.push(update.progress) },
    );

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ data: { reviewed: true, draft: { status: "approved" } } });
    expect(repo.decide).toHaveBeenCalledWith(expect.objectContaining({ reviewer: "human-reviewer", decision: "approve" }));
    expect(progress).toEqual([10, 35, 70, 100]);
    expect(logs).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: "editorial.review.awaiting_human" }),
      expect.objectContaining({ event: "editorial.review.completed" }),
    ]));
  });

  it("checks OAuth review and publish scopes before repository reads or elicitation", async () => {
    const repo = repository();
    const service = new XApprovalService(repo);
    const server = createEditorialHitlMcpServer(service, {
      mode: "oauth_http",
      scopes: {
        read: "editorial:read",
        review: "editorial:review",
        publish: "editorial:publish",
      },
    });
    const client = new Client({ name: "editorial-scope-order-test", version: "1.0.0" }, {
      capabilities: { elicitation: { form: {} } },
    });
    const elicitation = vi.fn(async () => ({ action: "cancel" as const }));
    client.setRequestHandler(ElicitRequestSchema, elicitation);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    closes.push(async () => { await client.close(); await server.close(); });

    const review = await client.callTool({
      name: "review_tesla_x_draft",
      arguments: { draftId: pending.id },
    });
    const publish = await client.callTool({
      name: "publish_tesla_x_draft",
      arguments: { draftId: pending.id },
    });

    expect(review.isError).toBe(true);
    expect(publish.isError).toBe(true);
    expect(repo.findById).not.toHaveBeenCalled();
    expect(elicitation).not.toHaveBeenCalled();
  });

  it.each([
    { tool: "review_tesla_x_draft", draft: pending, sideEffect: "decide" as const },
    { tool: "publish_tesla_x_draft", draft: { ...pending, status: "approved" as const }, sideEffect: "publish" as const },
  ])("rejects $tool when its OAuth token expires during human elicitation", async ({ tool, draft, sideEffect }) => {
    const startedAt = new Date("2026-08-08T14:48:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"], now: startedAt });
    const repo = repository({ findById: vi.fn(async () => draft) });
    const publishing = {
      preflight: vi.fn(async () => ({
        connected: true as const,
        username: "ev_news_editorial",
        scopes: ["tweet.read", "users.read", "tweet.write", "offline.access"],
        accessTokenExpiresAt: "2026-08-08T16:48:00.000Z",
      })),
      post: vi.fn(),
    };
    const server = createEditorialHitlMcpServer(
      new XApprovalService(repo, undefined, () => startedAt, publishing),
      {
        mode: "oauth_http",
        scopes: {
          read: "editorial:read",
          review: "editorial:review",
          publish: "editorial:publish",
        },
      },
    );
    const client = new Client({ name: "editorial-expiry-test", version: "1.0.0" }, {
      capabilities: { elicitation: { form: {} } },
    });
    client.setRequestHandler(ElicitRequestSchema, async () => {
      vi.setSystemTime(new Date(startedAt.getTime() + 6_000));
      return {
        action: "accept" as const,
        content: tool === "review_tesla_x_draft"
          ? {
              reviewer: "human-reviewer",
              decision: "approve",
              confirmation: `APPROVE ${draft.id}`,
            }
          : {
              actor: "human-publisher",
              confirmation: `PUBLISH_X|${draft.id}|${draft.contentHash}|@ev_news_editorial`,
            },
      };
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const authInfo: AuthInfo = {
      token: "test-token",
      clientId: "editorial-client",
      scopes: ["editorial:read", "editorial:review", "editorial:publish"],
      expiresAt: Math.floor(startedAt.getTime() / 1000) + 5,
      extra: { subject: "operator-a" },
    };
    const send = clientTransport.send.bind(clientTransport);
    clientTransport.send = (message, options) => send(message, { ...options, authInfo });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    closes.push(async () => { await client.close(); await server.close(); });

    const result = await client.callTool({ name: tool, arguments: { draftId: draft.id } });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([expect.objectContaining({ text: expect.stringMatching(/expired before action completion/i) })]);
    if (sideEffect === "decide") expect(repo.decide).not.toHaveBeenCalled();
    else {
      expect(repo.activateForPublishing).not.toHaveBeenCalled();
      expect(publishing.post).not.toHaveBeenCalled();
    }
  });

  it("prepares drafts through client-controlled sampling with two 900-token tool-free passes", async () => {
    const repo = repository({
      findTeslaCandidates: vi.fn(async () => [candidate]),
      createPendingDraft: vi.fn(async (input) => ({
        created: true,
        draft: {
          ...pending,
          rewrittenText: input.rewrite.text,
          agentProvider: input.rewrite.provider,
          agentModel: input.rewrite.model,
          agentMode: input.rewrite.mode,
          contentHash: createHash("sha256").update(input.rewrite.text).digest("hex"),
        },
      })),
    });
    const service = new XApprovalService(repo, undefined, () => new Date("2026-08-08T14:48:00.000Z"));
    const server = createEditorialHitlMcpServer(service);
    const client = new Client({ name: "editorial-sampling-test", version: "1.0.0" }, {
      capabilities: { sampling: {} },
    });
    const phases: string[] = [];
    const logs: unknown[] = [];
    client.setNotificationHandler(LoggingMessageNotificationSchema, (notification) => {
      logs.push(notification.params.data);
    });
    client.setRequestHandler(CreateMessageRequestSchema, async (request) => {
      phases.push(String((request.params.metadata as Record<string, unknown>)?.phase || ""));
      expect(request.params.maxTokens).toBe(EDITORIAL_MCP_SAMPLING_MAX_TOKENS);
      expect(request.params.includeContext).toBe("none");
      expect(request.params.tools).toBeUndefined();
      return {
        role: "assistant" as const,
        model: "qwen3.8:latest",
        content: { type: "text" as const, text: JSON.stringify({ text: rewrittenText }) },
        stopReason: "endTurn",
      };
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    closes.push(async () => { await client.close(); await server.close(); });

    const progress: Array<{ progress: number; total?: number; message?: string }> = [];
    const result = await client.callTool(
      {
        name: "prepare_tesla_x_drafts",
        arguments: { hours: 21, maxItems: 1, language: "tr" },
      },
      undefined,
      { onprogress: (update) => progress.push(update) },
    );

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      data: {
        createdCount: 1,
        failedCount: 0,
        drafts: [{ agentProvider: "mcp_sampling", agentModel: "qwen3.8:latest" }],
      },
    });
    expect(phases).toEqual(["localization", "homologation"]);
    expect(progress.map((update) => update.progress)).toEqual([5, 10, 15, 33, 52, 71, 90, 95, 100]);
    expect(progress.every((update) => update.total === 100)).toBe(true);
    expect(logs).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: "editorial.prepare.localization_started" }),
      expect.objectContaining({ event: "editorial.prepare.homologation_started" }),
      expect.objectContaining({ event: "editorial.prepare.completed" }),
    ]));
    const serializedLogs = JSON.stringify(logs);
    expect(serializedLogs).not.toContain(candidate.articleId);
    expect(serializedLogs).not.toContain(candidate.title);
    expect(serializedLogs).not.toContain(candidate.url);
    expect(serializedLogs).not.toContain(rewrittenText);
    expect(repo.createPendingDraft).toHaveBeenCalledWith(expect.objectContaining({
      rewrite: expect.objectContaining({
        provider: "mcp_sampling",
        audit: expect.objectContaining({ sampling_max_tokens_per_pass: 900 }),
      }),
    }));
  });

  it("fails before candidate processing when the MCP client does not support sampling", async () => {
    const repo = repository({ findTeslaCandidates: vi.fn(async () => [candidate]) });
    const server = createEditorialHitlMcpServer(new XApprovalService(repo));
    const client = new Client({ name: "editorial-no-sampling-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    closes.push(async () => { await client.close(); await server.close(); });

    const result = await client.callTool({
      name: "prepare_tesla_x_drafts",
      arguments: { hours: 21, maxItems: 1, language: "tr" },
    });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([expect.objectContaining({ text: expect.stringMatching(/Sampling capability/i) })]);
    expect(repo.findTeslaCandidates).not.toHaveBeenCalled();
  });

  it("publishes exact approved content only after a second human form elicitation", async () => {
    const approved = { ...pending, status: "approved" as const };
    const { client, repo, publishing, logs } = await connected({ draft: approved, elicitation: "publish" });
    const progress: number[] = [];

    const result = await client.callTool(
      { name: "publish_tesla_x_draft", arguments: { draftId: approved.id } },
      undefined,
      { onprogress: (update) => progress.push(update.progress) },
    );

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ data: { published: true, draft: { status: "posted" } } });
    expect(publishing.post).toHaveBeenCalledWith(approved.rewrittenText);
    expect(repo.activateForPublishing).toHaveBeenCalledWith(expect.objectContaining({ actor: "human-publisher" }));
    expect(progress).toEqual([10, 35, 60, 100]);
    expect(logs).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: "editorial.publish.awaiting_human" }),
      expect.objectContaining({ event: "editorial.publish.completed" }),
    ]));
  });
});
