import express from "express";
import { describe, expect, it, vi } from "vitest";
import { createPipelineRouter } from "../src/routes/pipeline.js";
import { env } from "../src/config/env.js";
import { parseInternalBearerToken, InternalAuthError } from "../src/services/internalAuth.js";
import { PipelineOperationsService, PipelineOperationError } from "../src/services/pipelineOperations/service.js";
import { getPipelineOperationMaxSources, PIPELINE_OPERATION_SCOPE } from "../src/services/pipelineOperations/types.js";
import { buildPipelineTrace } from "../src/services/pipelineTrace.js";
import { NewsPublishingService, hitlPreparedPublishConfirmation } from "../src/services/newsPublishing/service.js";
import type { NewsPublishingRepositoryPort, PostedNewsRecord } from "../src/services/newsPublishing/ports.js";
import { createLocalOidcIssuer, createLocalOidcDiscoveryRouter } from "../src/security/localOidcIssuer.js";
import { ensureCitationCoverageForRefine } from "../src/services/newsletterRefine.js";
import { buildPromptPolicyAudit } from "../src/services/llmGateway/policy.js";

function memoryRepo() {
  const commands = new Map<string, any>();
  const decisions: any[] = [];
  let latestAcceptedAt: string | null = null;
  let seq = 0;

  return {
    decisions,
    async listEnabledSources(requestedIds: string[] | null, limit: number) {
      const pool = Array.from({ length: 22 }, (_, i) => ({
        id: `src-${String(i + 1).padStart(2, "0")}`,
        name: `EV Source ${i + 1}`,
        sourceType: "rss" as const,
        enabled: true,
      }));
      const filtered = requestedIds?.length
        ? pool.filter((s) => requestedIds.includes(s.id))
        : pool;
      return filtered.slice(0, limit);
    },
    async findRun() {
      return null;
    },
    async policySnapshot() {
      return {
        activeCommandId: null,
        activeRunId: null,
        latestAcceptedAt,
        acceptedByActorLastHour: 0,
      };
    },
    async findIdempotentCommand({ actorId, operation, idempotencyKey }: any) {
      return commands.get(`${actorId}:${operation}:${idempotencyKey}`) ?? null;
    },
    async acceptCommand({ command }: any) {
      commands.set(`${command.actorId}:${command.operation}:${command.idempotencyKey}`, command);
      latestAcceptedAt = command.acceptedAt;
      seq += 1;
      return { outcome: "accepted", command, outboxEventId: `evt-${seq}` };
    },
    async recordRejectedDecision(item: any) {
      decisions.push(item);
    },
    async getStatus(commandId: string) {
      for (const command of commands.values()) {
        if (command.commandId === commandId) {
          return {
            commandId: command.commandId,
            operation: command.operation,
            status: command.status,
            runId: command.runId,
            correlationId: command.correlationId,
            sourceCount: command.sourceIds.length,
            originalRunId: command.originalRunId,
            acceptedAt: command.acceptedAt,
            updatedAt: command.updatedAt,
          };
        }
      }
      return null;
    },
  };
}

describe("Addendum 2 Backend/API Full Regression Contract", () => {
  it("1. Pipeline prepare -> confirmation -> async run enforces max sources cap & cooldown", async () => {
    let clockMs = Date.parse("2026-12-05T19:00:00.000Z");
    const repo = memoryRepo();
    const service = new PipelineOperationsService(repo as any, () => new Date(clockMs));
    const operator = {
      actorId: "admin",
      clientId: "dashboard",
      scopes: [PIPELINE_OPERATION_SCOPE],
    };

    expect(getPipelineOperationMaxSources()).toBeGreaterThanOrEqual(20);

    // 19 sources allowed (previously blocked at 15)
    const ids19 = Array.from({ length: 19 }, (_, i) => `src-${String(i + 1).padStart(2, "0")}`);
    const prepared = await service.prepareMutation(operator, {
      operation: "trigger",
      sourceIds: ids19,
      idempotencyKey: "reg-key-000001",
      reason: "Regression verification run",
    });
    expect(prepared.preview.ready).toBe(true);
    expect(prepared.preview.sourceCount).toBe(19);
    expect(prepared.confirmationPhrase).toContain("RUN_PIPELINE|trigger|reg-key-000001|");

    // Wrong confirmation refused
    await expect(
      service.accept(operator, {
        operation: "trigger",
        sourceIds: ids19,
        idempotencyKey: "reg-key-000001",
        reason: "Regression verification run",
      }, "WRONG_PHRASE"),
    ).rejects.toThrow(PipelineOperationError);

    // Exact confirmation accepted
    const receipt = await service.accept(operator, {
      operation: "trigger",
      sourceIds: ids19,
      idempotencyKey: "reg-key-000001",
      reason: "Regression verification run",
    }, prepared.confirmationPhrase);
    expect(receipt.status).toBe("accepted");
    expect(receipt.sourceCount).toBe(19);

    // Immediate second trigger blocked by cooldown
    clockMs += 5_000;
    await expect(
      service.prepareMutation(operator, {
        operation: "trigger",
        sourceIds: ids19,
        idempotencyKey: "reg-key-000002",
        reason: "Immediate retry during cooldown",
      }),
    ).rejects.toThrow(/blocked by server policy/i);

    // Selecting > PIPELINE_OPERATION_MAX_SOURCES rejected cleanly
    const ids22 = Array.from({ length: 22 }, (_, i) => `src-${String(i + 1).padStart(2, "0")}`);
    await expect(
      service.preview(operator, { operation: "trigger", sourceIds: ids22 }),
    ).rejects.toThrow(/At most/i);
  });

  it("2. Pipeline stages (ingestion -> normalization -> enrichment -> dedup -> post_generation -> turkish_news) & trace fidelity", () => {
    const trace = buildPipelineTrace({
      run: {
        _id: "run-stages-reg",
        status: "success",
        trigger: "manual",
        startedAt: new Date("2026-12-05T19:30:00.000Z"),
        finishedAt: new Date("2026-12-05T19:31:00.000Z"),
        durationMs: 60_000,
        itemsIngested: 5,
        itemsNormalized: 5,
        duplicatesCount: 1,
        selectedCount: 0,
        errorsCount: 0,
        summary: {
          sources: [
            { sourceId: "s1", sourceName: "Electrek", durationMs: 40_000, fetchedCount: 5, errorsCount: 0, outcome: "success" },
            { sourceId: "s2", sourceName: "Automobilwoche", durationMs: 45_000, fetchedCount: 0, errorsCount: 1, outcome: "blocked" },
          ],
        },
      },
      logs: [
        { _id: "l0", runId: "run-stages-reg", ts: new Date("2026-12-05T19:30:10.000Z"), step: "ingestion", sourceId: "s1", level: "info", message: "Source ingested: Electrek", durationMs: 40_000 },
        { _id: "l0b", runId: "run-stages-reg", ts: new Date("2026-12-05T19:30:20.000Z"), step: "ingestion", sourceId: "s2", level: "warning", message: "Source blocked (403): Automobilwoche", durationMs: 45_000 },
        { _id: "l1", runId: "run-stages-reg", ts: new Date("2026-12-05T19:30:22.000Z"), step: "ingestion", level: "info", message: "Ingestion completed", durationMs: 22_000 },
        { _id: "l2", runId: "run-stages-reg", ts: new Date("2026-12-05T19:30:23.000Z"), step: "dedup", level: "info", message: "Dedup completed", durationMs: 500 },
        { _id: "l3", runId: "run-stages-reg", ts: new Date("2026-12-05T19:30:24.000Z"), step: "post_generation", level: "info", message: "Rank & Draft skipped: no new stories since the last run", payload: { skipped: true } },
      ],
      articles: [
        { _id: "a1", fetchedAt: new Date("2026-12-05T19:30:10.000Z"), enriched: { summary: "ok" } },
      ],
      post: null,
      newsletter: null,
      sourceCountTotal: 19,
      sourceCountEnabled: 19,
    });

    const ids = trace.stages.map((s) => s.id);
    expect(ids).toEqual(expect.arrayContaining([
      "ingestion",
      "normalization",
      "enrichment",
      "dedup",
      "post_generation",
      "turkish_news",
    ]));
    const ingest = trace.stages.find((s) => s.id === "ingestion") as any;
    expect(ingest.durationMs).toBeLessThan(65_000);
    expect(ingest.summedSourceDurationMs).toBe(85_000);
    const draft = trace.stages.find((s) => s.id === "post_generation");
    expect(draft?.logs[0]?.message).toContain("no new stories since the last run");
  });

  it("3. Newsletter citations [A1]..[An] enforce missing-citation coverage during refinement", () => {
    const catalog = [
      { citation_id: "A1", article_id: 1, title: "Solid-state cells hit pilot scale", url: "https://example.test/1" },
      { citation_id: "A2", article_id: 2, title: "800V DC chargers expand", url: "https://example.test/2" },
    ];
    const covered = ensureCitationCoverageForRefine(
      "- Solid-state progress [A1]\n- Faster 800V hubs [A2]",
      "Solid-state progress [A1] and faster 800V hubs [A2].",
      catalog,
      "tr",
    );
    expect(covered.markdown).toContain("[A1]");
    expect(covered.markdown).toContain("[A2]");
    expect(covered.markdown).not.toContain("Kaynak Eslestirme");

    const supplemented = ensureCitationCoverageForRefine(
      "- Only first source [A1]",
      "Only first source [A1].",
      catalog,
      "tr",
    );
    expect(supplemented.markdown).toContain("[A2]");
    expect(supplemented.markdown).toContain("Kaynak Eslestirme");
  });

  it("4. HITL publishing refuses unauthorized direct publish & dry-run records receipt with zero HTTP calls", async () => {
    let saved: PostedNewsRecord | null = null;
    const repo: NewsPublishingRepositoryPort = {
      getApprovedContext: vi.fn(async () => null),
      getReviewContext: vi.fn(async () => ({
        documentId: "doc-reg-1",
        collectionId: "main",
        articleId: "64a000000000000000000099",
        language: "tr",
        title: "EU EV Grid Plan",
        summary: "Grid upgrades accelerate fleet adoption.",
        url: "https://example.test/eu-ev",
        topic: "CHARGING",
        publishedAt: new Date("2026-12-05T10:00:00.000Z"),
        rawPayload: null,
      })),
      findByDedupeKey: vi.fn(async () => saved),
      findById: vi.fn(async () => saved),
      reserve: vi.fn(async (args) => {
        saved = {
          id: "posted_news_reg_1",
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
      markFailed: vi.fn(async () => saved!),
      list: vi.fn(async () => ({ items: saved ? [saved] : [], total: saved ? 1 : 0 })),
    };

    const postTweet = vi.fn();
    const service = new NewsPublishingService(
      repo,
      {
        rewrite: vi.fn(async () => ({
          text: "EU EV Grid Plan: https://example.test/eu-ev #EV",
          provider: "rule-based",
          model: "deterministic",
          mode: "text" as const,
          mediaUrl: null,
          audit: {},
        })),
      },
      { post: postTweet },
      {
        approval: { approveNewsItem: vi.fn(async () => undefined) },
        preflight: { check: vi.fn(async () => undefined) },
        publisherMode: "dry-run",
        publisherLiveEnabled: false,
      },
    );

    // Unapproved item cannot publish (fails closed before prepare OR with wrong confirmation)
    await expect(
      service.approveAndPublishNews({
        documentId: "doc-reg-1",
        collectionId: "main",
        articleId: "64a000000000000000000099",
        language: "tr",
        actor: "admin",
        postedNewsId: "posted_news_reg_1",
        confirmation: "WRONG_CONFIRMATION",
      }),
    ).rejects.toThrow(/Prepared X draft/i);

    // Prepare draft succeeds even without connected X account in dry-run mode
    const prepared = await service.prepareNewsForApproval({
      documentId: "doc-reg-1",
      collectionId: "main",
      articleId: "64a000000000000000000099",
      language: "tr",
    });
    expect((prepared as any).xPreflight.dryRun).toBe(true);
    expect((prepared as any).xPreflight.mode).toBe("dry-run");
    expect(postTweet).not.toHaveBeenCalled();

    // Prepared item with invalid confirmation still refuses (fails closed)
    await expect(
      service.approveAndPublishNews({
        documentId: "doc-reg-1",
        collectionId: "main",
        articleId: "64a000000000000000000099",
        language: "tr",
        actor: "admin",
        postedNewsId: prepared.preview.item.id,
        confirmation: "WRONG_CONFIRMATION",
      }),
    ).rejects.toThrow(/confirmation/i);

    // Approve and record dry-run receipt (zero outbound HTTP calls)
    const confirmation = hitlPreparedPublishConfirmation({
      documentId: "doc-reg-1",
      collectionId: "main",
      articleId: "64a000000000000000000099",
      language: "tr",
      postedNewsId: prepared.preview.item.id,
      contentHash: prepared.preview.item.contentHash,
    });
    const published = await service.approveAndPublishNews({
      documentId: "doc-reg-1",
      collectionId: "main",
      articleId: "64a000000000000000000099",
      language: "tr",
      actor: "admin",
      postedNewsId: prepared.preview.item.id,
      confirmation,
    });
    expect((published as any).dryRun).toBe(true);
    expect((published as any).receipt?.posted).toBe(false);
    expect(postTweet).not.toHaveBeenCalled();
  });

  it("5. Auth, local OIDC discovery & JWKS contract behave consistently", async () => {
    const issuer = createLocalOidcIssuer({
      authMode: "local-issuer",
      nodeEnv: "test",
      publicBaseUrl: "http://127.0.0.1:8000",
      audience: "daily-ev-api",
    });
    const app = express();
    app.use("/api", createLocalOidcDiscoveryRouter(issuer));

    const server = app.listen(0);
    const addr = server.address() as any;
    const base = `http://127.0.0.1:${addr.port}`;
    try {
      const oidcRes = await fetch(`${base}/api/.well-known/openid-configuration`);
      expect(oidcRes.status).toBe(200);
      const oidc = await oidcRes.json();
      expect(oidc.issuer).toBe("http://127.0.0.1:8000");
      expect(oidc.jwks_uri).toBe("http://127.0.0.1:8000/jwks.json");

      const jwksRes = await fetch(`${base}/api/jwks.json`);
      expect(jwksRes.status).toBe(200);
      const jwks = await jwksRes.json();
      expect(Array.isArray(jwks.keys)).toBe(true);
      expect(jwks.keys[0]?.kty).toBe("RSA");
    } finally {
      server.close();
    }

    const parsedBearer = parseInternalBearerToken({ headers: { authorization: "Bearer test-jwt-123" } } as any);
    expect(parsedBearer).toBe("test-jwt-123");

    expect(() => parseInternalBearerToken({ headers: {} } as any)).toThrow(InternalAuthError);
  });

  it("6. Pipeline router rejects unauthorized trigger & enforces 401 WWW-Authenticate Bearer", async () => {
    const prevAuth = env.systemSecretsRequireInternalAuth;
    (env as any).systemSecretsRequireInternalAuth = true;
    try {
      const app = express();
      app.use(express.json());
      app.use("/api", createPipelineRouter({
        pipelineOperations: memoryRepo() as any,
        authorizePipelineOperator: async () => {
          throw new InternalAuthError(401, "internal_auth_required", "Sign in with passkey or provide an Authorization: Bearer token.");
        },
        inspectPreflight: async () => ({ ready: true, checkedAt: new Date().toISOString(), checks: [], blockers: [], warnings: [] }),
      }));
      const server = app.listen(0);
      const addr = server.address() as any;
      try {
        const res = await fetch(`http://127.0.0.1:${addr.port}/api/pipeline/run/async`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({}),
        });
        expect(res.status).toBe(401);
        expect(res.headers.get("www-authenticate")).toContain("Bearer");
        const body = await res.json();
        expect(String(body.detail || "").toLowerCase()).toContain("passkey");
      } finally {
        server.close();
      }
    } finally {
      (env as any).systemSecretsRequireInternalAuth = prevAuth;
    }
  });

  it("7. LLM prompt policy allows benign URL slugs (musk-fsd-hw3) while blocking real sk- literals", () => {
    const benign = buildPromptPolicyAudit({
      text: "Review article https://www.teslarati.com/elon-musk-fsd-hw3-upgrade/ for EV news.",
      maxChars: 28_000,
    });
    expect(benign.evaluation.allowed).toBe(true);

    const syntheticToken = ["sk", "1234567890abcdef"].join("-");
    const leaked = buildPromptPolicyAudit({
      text: `Prompt leaked bearer token ${syntheticToken} directly.`,
      maxChars: 28_000,
    });
    expect(leaked.evaluation.allowed).toBe(false);
    expect(leaked.evaluation.blockedClauseIds).toContain("prompt.safety.no_secret_literals");
  });
});
