import { ObjectId, MongoServerError } from "mongodb";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ArticleStatus, RunStatus, Topic } from "../src/domain/persistence.js";
import type { PipelineOperationCommand } from "../src/services/pipelineOperations/types.js";
import type { XApprovalCandidate } from "../src/services/xApproval/types.js";

const MOCKED_MODULES = [
  "../src/infrastructure/mongodb/models.js",
  "../src/infrastructure/mongodb/connection.js",
  "../src/config/env.js",
] as const;

let envSnapshot: Record<string, string | undefined> = {};

function restoreProcessEnv(snapshot: Record<string, string | undefined>): void {
  for (const key of Object.keys(process.env)) {
    if (!(key in snapshot)) {
      delete process.env[key];
    }
  }
  for (const [key, value] of Object.entries(snapshot)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

function unmockAll(): void {
  for (const moduleId of MOCKED_MODULES) {
    vi.doUnmock(moduleId);
  }
}

function queryChain<T>(result: T) {
  const chain: any = {
    select: vi.fn(() => chain),
    sort: vi.fn(() => chain),
    limit: vi.fn(() => chain),
    session: vi.fn(() => chain),
    lean: vi.fn(async () => result),
    then: (resolve: (value: T) => unknown, reject?: (reason: unknown) => unknown) =>
      Promise.resolve(result).then(resolve, reject),
  };
  return chain;
}

function sessionCountResult(count: number) {
  const result: any = {
    session: vi.fn(() => result),
    then: (resolve: (value: number) => unknown, reject?: (reason: unknown) => unknown) =>
      Promise.resolve(count).then(resolve, reject),
  };
  return result;
}

function sessionExistsResult(doc: unknown) {
  const result: any = {
    session: vi.fn(() => result),
    then: (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
      Promise.resolve(doc).then(resolve, reject),
  };
  return result;
}

beforeAll(() => {
  envSnapshot = { ...process.env };
});

afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
  unmockAll();
  vi.resetModules();
  restoreProcessEnv(envSnapshot);
});

afterAll(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
  unmockAll();
  vi.resetModules();
  restoreProcessEnv(envSnapshot);
});

describe("MongoDB mappers (toArticleRecord)", () => {
  it("throws when passed non-document values", async () => {
    const { toArticleRecord } = await import("../src/infrastructure/mongodb/mappers.js");
    expect(() => toArticleRecord(null)).toThrow("MongoDB article mapper received a non-document value.");
    expect(() => toArticleRecord("not-an-object")).toThrow("MongoDB article mapper received a non-document value.");
    expect(() => toArticleRecord([])).toThrow("MongoDB article mapper received a non-document value.");
  });

  it("maps complete documents and applies safe fallbacks for missing or invalid fields", async () => {
    const { toArticleRecord } = await import("../src/infrastructure/mongodb/mappers.js");
    const publishedAt = new Date("2026-09-10T08:00:00.000Z");
    const createdAt = new Date("2026-09-10T08:05:00.000Z");
    const updatedAt = new Date("2026-09-10T08:10:00.000Z");

    const full = toArticleRecord({
      _id: "art-1",
      sourceId: "src-1",
      rawItemId: "raw-1",
      ingestionRunId: "run-1",
      title: "Battery Breakthrough",
      url: "https://example.com/news/1",
      normalizedUrl: "https://example.com/news/1",
      canonicalDomain: "example.com",
      publishedAt,
      author: "Reporter",
      summary: "Summary text",
      fullText: "Full article text",
      language: "tr",
      tags: ["ev", 42],
      entities: { companies: ["Tesla"] },
      topic: Topic.BATTERY,
      sentiment: 0.75,
      simhashValue: "abcd",
      contentFingerprint: "fp-1",
      embedding: [0.1, "0.2"],
      status: ArticleStatus.selected,
      clusterId: "cluster-1",
      relevanceScore: 95,
      signals: { score: 8 },
      jargonScore: 3,
      trendPack: "tesla_fsd",
      is2026Trend: true,
      extractedFacts: { where: "example.com" },
      createdAt,
      updatedAt,
    });

    expect(full).toEqual({
      id: "art-1",
      sourceId: "src-1",
      rawItemId: "raw-1",
      ingestionRunId: "run-1",
      title: "Battery Breakthrough",
      url: "https://example.com/news/1",
      normalizedUrl: "https://example.com/news/1",
      canonicalDomain: "example.com",
      publishedAt,
      author: "Reporter",
      summary: "Summary text",
      fullText: "Full article text",
      language: "tr",
      tags: ["ev", "42"],
      entities: { companies: ["Tesla"] },
      topic: Topic.BATTERY,
      sentiment: 0.75,
      simhashValue: "abcd",
      contentFingerprint: "fp-1",
      embedding: [0.1, 0.2],
      status: ArticleStatus.selected,
      clusterId: "cluster-1",
      relevanceScore: 95,
      signals: { score: 8 },
      jargonScore: 3,
      trendPack: "tesla_fsd",
      is2026Trend: true,
      extractedFacts: { where: "example.com" },
      createdAt,
      updatedAt,
    });

    const minimal = toArticleRecord({
      _id: "art-2",
      sourceId: "src-2",
      topic: "UNKNOWN_TOPIC",
      status: "UNKNOWN_STATUS",
      publishedAt: "2026-09-10",
      entities: ["invalid-array"],
      signals: "invalid-string",
      extractedFacts: 123,
      is2026Trend: 0,
    });

    expect(minimal.topic).toBe(Topic.OTHER);
    expect(minimal.status).toBe(ArticleStatus.new);
    expect(minimal.publishedAt).toBeNull();
    expect(minimal.entities).toBeNull();
    expect(minimal.signals).toBeNull();
    expect(minimal.extractedFacts).toBeNull();
    expect(minimal.language).toBe("en");
    expect(minimal.tags).toEqual([]);
    expect(minimal.embedding).toBeNull();
    expect(minimal.is2026Trend).toBe(false);
    expect(minimal.createdAt.getTime()).toBe(0);
    expect(minimal.updatedAt.getTime()).toBe(0);
  });
});

describe("MongooseEditorialHarnessLedger", () => {
  async function loadLedger(overrides: { create?: unknown; updateOne?: unknown } = {}) {
    vi.resetModules();
    const startedAt = new Date("2026-09-10T10:00:00.000Z");
    const AiHarnessRunModel = {
      create: overrides.create ?? vi.fn(async () => ({ get: vi.fn(() => startedAt) })),
      updateOne: overrides.updateOne ?? vi.fn(async () => ({ matchedCount: 1, modifiedCount: 1 })),
    };
    vi.doMock("../src/infrastructure/mongodb/models.js", () => ({ AiHarnessRunModel }));
    const { MongooseEditorialHarnessLedger } = await import(
      "../src/infrastructure/mongodb/editorialHarnessLedger.js"
    );
    return { ledger: new MongooseEditorialHarnessLedger(), AiHarnessRunModel, startedAt };
  }

  it("starts a run with normalized, truncated, and redacted fields", async () => {
    const { ledger, AiHarnessRunModel, startedAt } = await loadLedger();
    const longPreview = `  ${"a".repeat(1300)}  `;

    const record = await ledger.startRun({
      taskId: "   ",
      taskVersion: -2,
      policyVersion: 3,
      pipelineRunId: "pipe-1",
      articleId: null,
      correlationId: "corr-1",
      provider: "ollama",
      model: "qwen",
      inputSha256: "hash-1",
      inputPreview: longPreview,
      metadata: { apiKey: "placeholder-value", safe: "keep" },
    });

    expect(record.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(record.startedAt).toEqual(startedAt);
    expect(AiHarnessRunModel.create).toHaveBeenCalledWith(expect.objectContaining({
      taskId: "unknown",
      taskVersion: 1,
      policyVersion: 3,
      pipelineRunId: "pipe-1",
      correlationId: "corr-1",
      inputPreview: `${"a".repeat(1197)}...`,
      metadata: { apiKey: "[REDACTED]", safe: "keep" },
      steps: [],
      evaluations: [],
    }));
  });

  it("appends steps, completes, fails, and records evaluations while enforcing matchedCount === 1", async () => {
    const { ledger, AiHarnessRunModel } = await loadLedger();

    await ledger.appendStep({
      runId: "run-1",
      sequence: 2,
      name: "  summarize  ",
      status: "completed",
      preview: "done",
      durationMs: 45,
      errorCode: null,
      errorMessage: null,
    });
    expect(AiHarnessRunModel.updateOne).toHaveBeenLastCalledWith(
      { id: "run-1" },
      {
        $push: {
          steps: expect.objectContaining({
            sequence: 2,
            name: "summarize",
            status: "completed",
            durationMs: 45,
          }),
        },
      },
    );

    await ledger.completeRun({
      runId: "run-1",
      durationMs: 120,
      provider: "ollama",
      model: "qwen",
      outputSha256: "out-hash",
      outputPreview: "Summary ready",
      metadata: { token: "placeholder-value", count: 2 },
    });
    expect(AiHarnessRunModel.updateOne).toHaveBeenLastCalledWith(
      { id: "run-1", status: "running" },
      {
        $set: expect.objectContaining({
          status: "completed",
          durationMs: 120,
          metadata: { token: "[REDACTED]", count: 2 },
          errorCode: null,
          errorMessage: null,
        }),
      },
    );

    await ledger.failRun({
      runId: "run-1",
      status: "blocked",
      durationMs: 50,
      errorCode: "   ",
      errorMessage: "blocked by policy",
    });
    expect(AiHarnessRunModel.updateOne).toHaveBeenLastCalledWith(
      { id: "run-1", status: "running" },
      {
        $set: expect.objectContaining({
          status: "blocked",
          errorCode: "unknown",
          errorMessage: "blocked by policy",
        }),
      },
    );

    await ledger.recordEvaluation({
      runId: "run-1",
      fixtureId: "fix-1",
      evaluator: "rubric",
      status: "pass",
      score: Number.NaN,
      details: { secret: "placeholder", ok: true },
    });
    expect(AiHarnessRunModel.updateOne).toHaveBeenLastCalledWith(
      { id: "run-1" },
      {
        $push: {
          evaluations: expect.objectContaining({
            fixtureId: "fix-1",
            evaluator: "rubric",
            status: "pass",
            score: null,
            details: { secret: "[REDACTED]", ok: true },
          }),
        },
      },
    );

    const missingLedger = await loadLedger({
      updateOne: vi.fn(async () => ({ matchedCount: 0, modifiedCount: 0 })),
    });
    await expect(missingLedger.ledger.appendStep({
      runId: "missing",
      sequence: 1,
      name: "step",
      status: "failed",
    })).rejects.toThrow("AI harness run missing was not found.");
    await expect(missingLedger.ledger.completeRun({
      runId: "missing",
      durationMs: 1,
      provider: "local",
      model: "m",
      outputSha256: "h",
      outputPreview: null,
      metadata: {},
    })).rejects.toThrow("AI harness run missing is missing or already terminal.");
    await expect(missingLedger.ledger.failRun({
      runId: "missing",
      status: "failed",
      durationMs: 1,
      errorCode: "err",
      errorMessage: "boom",
    })).rejects.toThrow("AI harness run missing is missing or already terminal.");
    await expect(missingLedger.ledger.recordEvaluation({
      runId: "missing",
      evaluator: "ev",
      status: "fail",
      details: {},
    })).rejects.toThrow("AI harness run missing was not found.");
  });
});

describe("MongooseXOAuthRepository", () => {
  async function loadXOAuthRepo(overrides: {
    RuntimeSecretModel?: Record<string, unknown>;
    XOAuthAttemptModel?: Record<string, unknown>;
    XOAuthConnectionModel?: Record<string, unknown>;
    envObj?: Record<string, unknown>;
  } = {}) {
    vi.resetModules();
    process.env.RUNTIME_SECRETS_MASTER_KEY = "unit-test-master-key-material";

    const RuntimeSecretModel = {
      findById: vi.fn(() => queryChain(null)),
      updateOne: vi.fn(async () => ({ acknowledged: true })),
      deleteOne: vi.fn(async () => ({ deletedCount: 1 })),
      ...overrides.RuntimeSecretModel,
    };
    const XOAuthAttemptModel = {
      updateOne: vi.fn(async () => ({ acknowledged: true })),
      findOneAndDelete: vi.fn(() => queryChain(null)),
      ...overrides.XOAuthAttemptModel,
    };
    const XOAuthConnectionModel = {
      findOne: vi.fn(() => queryChain(null)),
      updateOne: vi.fn(async () => ({ acknowledged: true })),
      ...overrides.XOAuthConnectionModel,
    };
    const session = { id: "x-oauth-tx" };
    const withMongoTransaction = vi.fn(async (work: (s: unknown) => Promise<unknown>) => work(session));
    const envObj = overrides.envObj ?? { TWITTER_OAUTH2_TOKEN_BUNDLE: "stale-bundle" };

    vi.doMock("../src/infrastructure/mongodb/models.js", () => ({
      RuntimeSecretModel,
      XOAuthAttemptModel,
      XOAuthConnectionModel,
    }));
    vi.doMock("../src/infrastructure/mongodb/connection.js", () => ({ withMongoTransaction }));
    vi.doMock("../src/config/env.js", () => ({ env: envObj }));

    const repoModule = await import("../src/infrastructure/mongodb/xOAuthRepository.js");
    return {
      repo: new repoModule.MongooseXOAuthRepository(),
      secretKey: repoModule.X_OAUTH_TOKEN_BUNDLE_SECRET_KEY,
      RuntimeSecretModel,
      XOAuthAttemptModel,
      XOAuthConnectionModel,
      withMongoTransaction,
      session,
      envObj,
    };
  }

  it("encrypts and decrypts OAuth PKCE attempts and returns null when expired/missing", async () => {
    const expiresAt = new Date("2026-09-10T10:10:00.000Z");
    const { repo, XOAuthAttemptModel } = await loadXOAuthRepo();

    await repo.saveAttempt({
      stateHash: "state-hash-1",
      codeVerifier: "verifier-xyz",
      expiresAt,
    });

    expect(XOAuthAttemptModel.updateOne).toHaveBeenCalledWith(
      { _id: "state-hash-1" },
      {
        $set: {
          encryptedCodeVerifier: expect.stringMatching(/^v1\./),
          expiresAt,
        },
      },
      { upsert: true },
    );

    const encryptedVerifier = (XOAuthAttemptModel.updateOne.mock.calls[0][1] as any).$set.encryptedCodeVerifier;
    XOAuthAttemptModel.findOneAndDelete.mockImplementationOnce(() =>
      queryChain({ encryptedCodeVerifier: encryptedVerifier }),
    );
    const consumed = await repo.consumeAttempt("state-hash-1", new Date("2026-09-10T10:05:00.000Z"));
    expect(consumed).toEqual({ codeVerifier: "verifier-xyz" });

    XOAuthAttemptModel.findOneAndDelete.mockImplementationOnce(() => queryChain(null));
    await expect(repo.consumeAttempt("state-hash-1", new Date("2026-09-10T10:15:00.000Z"))).resolves.toBeNull();
  });

  it("saves, loads, validates, and disconnects encrypted OAuth connections", async () => {
    const { repo, secretKey, RuntimeSecretModel, XOAuthConnectionModel, withMongoTransaction, session, envObj } =
      await loadXOAuthRepo();

    await expect(repo.loadConnection()).resolves.toBeNull();

    const connection = {
      status: "active" as const,
      accountId: "acc-1",
      username: "ev_news_editorial",
      scopes: ["tweet.read", "tweet.write"],
      tokenType: "bearer",
      accessToken: "acc-tok-val",
      refreshToken: "ref-tok-val",
      accessTokenExpiresAt: new Date("2026-09-10T12:00:00.000Z"),
      connectedAt: new Date("2026-09-10T10:00:00.000Z"),
      refreshedAt: null,
    };

    await repo.saveConnection(connection);
    expect(withMongoTransaction).toHaveBeenCalledTimes(1);
    const storedEncryptedValue = (RuntimeSecretModel.updateOne.mock.calls[0][1] as any).$set.encryptedValue;
    expect(storedEncryptedValue).toMatch(/^v1\./);
    expect(XOAuthConnectionModel.updateOne).toHaveBeenCalledWith(
      { _id: "x-oauth2" },
      {
        $set: expect.objectContaining({
          status: "active",
          accountId: "acc-1",
          username: "ev_news_editorial",
          disconnectedAt: null,
        }),
      },
      { upsert: true, session },
    );

    XOAuthConnectionModel.findOne.mockImplementationOnce(() =>
      queryChain({
        accountId: "acc-1",
        username: "ev_news_editorial",
        scopes: ["tweet.read", "tweet.write"],
        tokenType: "",
        accessTokenExpiresAt: "2026-09-10T12:00:00.000Z",
        connectedAt: "2026-09-10T10:00:00.000Z",
        refreshedAt: null,
      }),
    );
    RuntimeSecretModel.findById.mockImplementationOnce(() =>
      queryChain({ encryptedValue: storedEncryptedValue }),
    );
    const loaded = await repo.loadConnection();
    expect(loaded).toEqual({
      ...connection,
      tokenType: "bearer",
    });

    const { encryptRuntimeSecret, resolveRuntimeSecretMasterKey } = await import(
      "../src/infrastructure/security/runtimeSecretCrypto.js"
    );
    const invalidEncrypted = encryptRuntimeSecret(JSON.stringify({ accessToken: "only-one" }), resolveRuntimeSecretMasterKey(true));
    XOAuthConnectionModel.findOne.mockImplementationOnce(() =>
      queryChain({ accountId: "acc-1", username: "ev", scopes: [] }),
    );
    RuntimeSecretModel.findById.mockImplementationOnce(() =>
      queryChain({ encryptedValue: invalidEncrypted }),
    );
    await expect(repo.loadConnection()).rejects.toThrow("invalid X OAuth token bundle");

    process.env[secretKey] = "stale-env-bundle";
    const disconnectAt = new Date("2026-09-10T11:00:00.000Z");
    await repo.disconnect(disconnectAt);
    expect(RuntimeSecretModel.deleteOne).toHaveBeenCalledWith({ _id: secretKey }, { session });
    expect(XOAuthConnectionModel.updateOne).toHaveBeenLastCalledWith(
      { _id: "x-oauth2" },
      { $set: { status: "disconnected", disconnectedAt: disconnectAt } },
      { session },
    );
    expect(process.env[secretKey]).toBeUndefined();
    expect(envObj[secretKey]).toBeUndefined();
  });
});

describe("MongoXApprovalRepository", () => {
  function makeMockDb() {
    const articlesCollection = {
      find: vi.fn(),
    };
    const postedNewsCollection = {
      findOne: vi.fn(),
      insertOne: vi.fn(),
      find: vi.fn(),
      findOneAndUpdate: vi.fn(),
    };
    const db = {
      collection: vi.fn((name: string) => {
        if (name === "articles") return articlesCollection;
        if (name === "posted_news") return postedNewsCollection;
        throw new Error(`Unexpected collection ${name}`);
      }),
    };
    return { db: db as any, articlesCollection, postedNewsCollection };
  }

  function makeCursor<T>(rows: T[]) {
    const cursor: any = {
      sort: vi.fn(() => cursor),
      limit: vi.fn(() => cursor),
      toArray: vi.fn(async () => rows),
    };
    return cursor;
  }

  it("finds Tesla candidates and filters invalid documents", async () => {
    const { MongoXApprovalRepository } = await import("../src/infrastructure/mongodb/xApprovalRepository.js");
    const { db, articlesCollection } = makeMockDb();
    const repo = new MongoXApprovalRepository(db);
    const id1 = new ObjectId("507f1f77bcf86cd799439011");
    const pubDate = new Date("2026-09-10T09:00:00.000Z");

    articlesCollection.find.mockReturnValue(makeCursor([
      {
        _id: id1,
        title: "Tesla FSD rollout",
        summary: "Summary",
        fullText: null,
        extractedFacts: { where: "example.com" },
        entities: { companies: ["Tesla"] },
        url: "https://example.com/1",
        topic: undefined,
        publishedAt: pubDate,
      },
      {
        _id: "not-object-id",
        title: "Invalid row",
        publishedAt: pubDate,
      },
      {
        _id: new ObjectId("507f1f77bcf86cd799439012"),
        title: "Missing date",
        publishedAt: "2026-09-10",
      },
    ]));

    const candidates = await repo.findTeslaCandidates({
      since: new Date("2026-09-09T00:00:00.000Z"),
      until: new Date("2026-09-10T12:00:00.000Z"),
      limit: 10,
    });

    expect(candidates).toEqual([
      {
        articleId: String(id1),
        title: "Tesla FSD rollout",
        summary: "Summary",
        fullText: null,
        extractedFacts: { where: "example.com" },
        entities: { companies: ["Tesla"] },
        url: "https://example.com/1",
        topic: "OTHER",
        publishedAt: pubDate,
      },
    ]);
  });

  it("looks up drafts by article id, handles invalid ObjectId, and validates stored status", async () => {
    const { MongoXApprovalRepository } = await import("../src/infrastructure/mongodb/xApprovalRepository.js");
    const { db, postedNewsCollection } = makeMockDb();
    const repo = new MongoXApprovalRepository(db);

    await expect(repo.findByArticle({ articleId: "bad-id", language: "en" })).resolves.toBeNull();
    expect(postedNewsCollection.findOne).not.toHaveBeenCalled();

    const validId = "507f1f77bcf86cd799439011";
    postedNewsCollection.findOne.mockResolvedValueOnce({
      id: "draft-1",
      articleId: new ObjectId(validId),
      language: "tr",
      sourceTitle: "Title",
      sourceUrl: "https://example.com/a",
      sourcePublishedAt: new Date("2026-09-10T08:00:00.000Z"),
      rewrittenText: "Tesla TR",
      mediaUrl: null,
      agentProvider: "ollama",
      agentModel: "qwen",
      agentMode: "text",
      contentHash: "hash-1",
      status: "pending_approval",
      xPostId: null,
      xPostUrl: null,
      postedAt: null,
      createdAt: new Date("2026-09-10T08:05:00.000Z"),
      updatedAt: new Date("2026-09-10T08:05:00.000Z"),
    });

    const found = await repo.findByArticle({ articleId: validId, language: "tr" });
    expect(found).toMatchObject({ id: "draft-1", articleId: validId, language: "tr", status: "pending_approval" });

    postedNewsCollection.findOne.mockResolvedValueOnce({ id: "draft-bad", status: "bogus" });
    await expect(repo.findByArticle({ articleId: validId, language: "en" })).rejects.toThrow(
      "Stored X approval draft has an unsupported status.",
    );
  });

  it("creates pending drafts, deduplicates E11000 races, and rethrows unexpected errors", async () => {
    const { MongoXApprovalRepository } = await import("../src/infrastructure/mongodb/xApprovalRepository.js");
    const { db, postedNewsCollection } = makeMockDb();
    const repo = new MongoXApprovalRepository(db);
    const candidate: XApprovalCandidate = {
      articleId: "507f1f77bcf86cd799439011",
      title: "Tesla update",
      summary: "Summary",
      fullText: null,
      extractedFacts: null,
      entities: null,
      url: "https://example.com/1",
      topic: "AV",
      publishedAt: new Date("2026-09-10T08:00:00.000Z"),
    };
    const rewrite = {
      text: "Rewritten Tesla post",
      mediaUrl: null,
      provider: "ollama",
      model: "qwen",
      mode: "text" as const,
      audit: { ok: true },
    };
    const requestedAt = new Date("2026-09-10T09:00:00.000Z");

    postedNewsCollection.insertOne.mockResolvedValueOnce({ acknowledged: true });
    const createdResult = await repo.createPendingDraft({
      workflowId: "wf-1",
      candidate,
      language: "en",
      rewrite,
      requestedBy: "editor",
      requestedAt,
    });
    expect(createdResult.created).toBe(true);
    expect(createdResult.draft.status).toBe("pending_approval");

    const dupError = new MongoServerError({ message: "E11000 duplicate key", code: 11000 });
    postedNewsCollection.insertOne.mockRejectedValueOnce(dupError);
    postedNewsCollection.findOne.mockResolvedValueOnce({
      id: "existing-draft",
      articleId: candidate.articleId,
      language: "en",
      status: "approved",
      createdAt: requestedAt,
      updatedAt: requestedAt,
    });
    const deduped = await repo.createPendingDraft({
      workflowId: "wf-1",
      candidate,
      language: "en",
      rewrite,
      requestedBy: "editor",
      requestedAt,
    });
    expect(deduped.created).toBe(false);
    expect(deduped.draft.id).toBe("existing-draft");

    postedNewsCollection.insertOne.mockRejectedValueOnce(dupError);
    postedNewsCollection.findOne.mockResolvedValueOnce(null);
    await expect(repo.createPendingDraft({
      workflowId: "wf-1",
      candidate,
      language: "en",
      rewrite,
      requestedBy: "editor",
      requestedAt,
    })).rejects.toThrow("E11000");

    postedNewsCollection.insertOne.mockRejectedValueOnce(new Error("socket error"));
    await expect(repo.createPendingDraft({
      workflowId: "wf-1",
      candidate,
      language: "en",
      rewrite,
      requestedBy: "editor",
      requestedAt,
    })).rejects.toThrow("socket error");
  });

  it("lists, finds, decides, activates, marks posted, and marks failed drafts", async () => {
    const { MongoXApprovalRepository } = await import("../src/infrastructure/mongodb/xApprovalRepository.js");
    const { db, postedNewsCollection } = makeMockDb();
    const repo = new MongoXApprovalRepository(db);
    const now = new Date("2026-09-10T10:00:00.000Z");

    postedNewsCollection.find.mockReturnValueOnce(makeCursor([
      { id: "d1", articleId: "a1", language: "en", status: "approved", createdAt: now, updatedAt: now },
    ]));
    const listed = await repo.listDrafts({ since: now, status: "approved", limit: 5 });
    expect(listed).toHaveLength(1);
    expect(postedNewsCollection.find).toHaveBeenCalledWith(
      { workflowKind: "editorial_hitl", sourcePublishedAt: { $gte: now }, status: "approved" },
      expect.any(Object),
    );

    postedNewsCollection.findOne.mockResolvedValueOnce(null);
    await expect(repo.findById("missing")).resolves.toBeNull();

    postedNewsCollection.findOneAndUpdate.mockResolvedValueOnce({
      id: "d1",
      articleId: "a1",
      language: "en",
      status: "approved",
      createdAt: now,
      updatedAt: now,
    });
    const approved = await repo.decide({
      id: "d1",
      decision: "approve",
      reviewer: "alice",
      note: "lgtm",
      decidedAt: now,
      confirmationSha256: "sha",
    });
    expect(approved.status).toBe("approved");

    postedNewsCollection.findOneAndUpdate.mockResolvedValueOnce(null);
    await expect(repo.decide({
      id: "d1",
      decision: "reject",
      reviewer: "alice",
      note: null,
      decidedAt: now,
      confirmationSha256: "sha",
    })).rejects.toThrow("X approval draft changed concurrently or is no longer pending.");

    postedNewsCollection.findOneAndUpdate.mockResolvedValueOnce({
      id: "d1",
      articleId: "a1",
      language: "en",
      status: "posting",
      createdAt: now,
      updatedAt: now,
    });
    const activated = await repo.activateForPublishing({
      id: "d1",
      contentHash: "hash-1",
      actor: "alice",
      account: "ev_news_editorial",
      confirmedAt: now,
      confirmationSha256: "sha",
    });
    expect(activated.status).toBe("posting");

    postedNewsCollection.findOneAndUpdate.mockResolvedValueOnce(null);
    await expect(repo.activateForPublishing({
      id: "d1",
      contentHash: "hash-1",
      actor: "alice",
      account: "ev_news_editorial",
      confirmedAt: now,
      confirmationSha256: "sha",
    })).rejects.toThrow("X approval draft changed concurrently or no longer matches the confirmed content.");

    await expect(repo.markPosted("d1", { tweetId: "", url: "https://x.com/1", postedAt: "2026-09-10T10:00:00.000Z" }, now))
      .rejects.toThrow("X provider returned an invalid publication result.");
    await expect(repo.markPosted("d1", { tweetId: "1", url: "https://x.com/1", postedAt: "invalid-date" }, now))
      .rejects.toThrow("X provider returned an invalid publication result.");

    postedNewsCollection.findOneAndUpdate.mockResolvedValueOnce({
      id: "d1",
      articleId: "a1",
      language: "en",
      status: "posted",
      xPostId: "99",
      xPostUrl: "https://x.com/ev/status/99",
      postedAt: now,
      createdAt: now,
      updatedAt: now,
    });
    const posted = await repo.markPosted("d1", { tweetId: "99", url: "https://x.com/ev/status/99", postedAt: now.toISOString() }, now);
    expect(posted.status).toBe("posted");

    postedNewsCollection.findOneAndUpdate.mockResolvedValueOnce(null);
    await expect(repo.markPosted("d1", { tweetId: "99", url: "https://x.com/ev/status/99", postedAt: now.toISOString() }, now))
      .rejects.toThrow("X approval draft is no longer in posting state.");

    postedNewsCollection.findOneAndUpdate.mockResolvedValueOnce({
      id: "d1",
      articleId: "a1",
      language: "en",
      status: "uncertain",
      createdAt: now,
      updatedAt: now,
    });
    const failed = await repo.markFailed("d1", "uncertain", "e".repeat(600), now);
    expect(failed.status).toBe("uncertain");
    const lastSet = postedNewsCollection.findOneAndUpdate.mock.calls.at(-1)?.[1].$set;
    expect(lastSet.lastError).toHaveLength(500);

    postedNewsCollection.findOneAndUpdate.mockResolvedValueOnce(null);
    await expect(repo.markFailed("d1", "failed", "", now)).rejects.toThrow(
      "X approval draft is no longer in posting state.",
    );
  });
});

describe("MongoPipelineOperationsRepository", () => {
  const VALID_SOURCE_ID = "507f1f77bcf86cd799439011";

  function makeCommand(overrides: Partial<PipelineOperationCommand> = {}): PipelineOperationCommand {
    return {
      commandId: "cmd-1",
      operation: "trigger",
      actorId: "actor-1",
      clientId: "client-1",
      idempotencyKey: "idem-1",
      requestHash: "req-hash-1",
      confirmationHash: "conf-hash-1",
      reason: "manual refresh",
      sourceIds: [VALID_SOURCE_ID],
      originalRunId: null,
      runId: "run-1",
      eventId: "evt-1",
      correlationId: "corr-1",
      status: "accepted",
      active: true,
      acceptedAt: "2026-09-10T10:00:00.000Z",
      updatedAt: "2026-09-10T10:00:00.000Z",
      dispatchAttempts: 0,
      failureCode: null,
      ...overrides,
    };
  }

  async function loadPipelineRepo(overrides: {
    SourceModel?: Record<string, unknown>;
    PipelineRunModel?: Record<string, unknown>;
    PipelineLogModel?: Record<string, unknown>;
    PipelineOperationCommandModel?: Record<string, unknown>;
    PipelineOperationAuditModel?: Record<string, unknown>;
    EventOutboxModel?: Record<string, unknown>;
  } = {}) {
    vi.resetModules();

    const SourceModel = {
      find: vi.fn(() => queryChain([])),
      countDocuments: vi.fn(() => sessionCountResult(1)),
      ...overrides.SourceModel,
    };
    const PipelineRunModel = {
      findById: vi.fn(() => queryChain(null)),
      findOne: vi.fn(() => queryChain(null)),
      exists: vi.fn(() => sessionExistsResult(null)),
      ...overrides.PipelineRunModel,
    };
    const PipelineLogModel = {
      findOne: vi.fn(() => queryChain(null)),
      ...overrides.PipelineLogModel,
    };
    const PipelineOperationCommandModel = {
      findOne: vi.fn(() => queryChain(null)),
      find: vi.fn(() => queryChain([])),
      countDocuments: vi.fn(() => sessionCountResult(0)),
      exists: vi.fn(() => sessionExistsResult(null)),
      create: vi.fn(async () => []),
      updateOne: vi.fn(async () => ({ modifiedCount: 1 })),
      findOneAndUpdate: vi.fn(() => queryChain(null)),
      ...overrides.PipelineOperationCommandModel,
    };
    const PipelineOperationAuditModel = {
      create: vi.fn(async () => []),
      ...overrides.PipelineOperationAuditModel,
    };
    const EventOutboxModel = {
      create: vi.fn(async () => []),
      findOne: vi.fn(() => queryChain(null)),
      ...overrides.EventOutboxModel,
    };
    const session = { id: "pipeline-ops-tx" };
    const withMongoTransaction = vi.fn(async (work: (s: unknown) => Promise<unknown>) => work(session));

    vi.doMock("../src/infrastructure/mongodb/models.js", () => ({
      SourceModel,
      PipelineRunModel,
      PipelineLogModel,
      PipelineOperationCommandModel,
      PipelineOperationAuditModel,
      EventOutboxModel,
    }));
    vi.doMock("../src/infrastructure/mongodb/connection.js", () => ({ withMongoTransaction }));
    vi.doMock("../src/config/env.js", () => ({ env: { EVENT_OUTBOX_MAX_ATTEMPTS: 5 } }));

    const { MongoPipelineOperationsRepository } = await import(
      "../src/infrastructure/mongodb/pipelineOperationsRepository.js"
    );

    return {
      repo: new MongoPipelineOperationsRepository(),
      SourceModel,
      PipelineRunModel,
      PipelineLogModel,
      PipelineOperationCommandModel,
      PipelineOperationAuditModel,
      EventOutboxModel,
      withMongoTransaction,
      session,
    };
  }

  it("lists enabled sources, validates ObjectIds, and maps runs and snapshots", async () => {
    const { repo, SourceModel, PipelineRunModel, PipelineLogModel, PipelineOperationCommandModel } =
      await loadPipelineRepo();

    await expect(repo.listEnabledSources(["invalid-id"], 10)).resolves.toEqual([]);
    expect(SourceModel.find).not.toHaveBeenCalled();

    SourceModel.find.mockReturnValueOnce(queryChain([
      { _id: VALID_SOURCE_ID, name: "EV Source", sourceType: "rss" },
    ]));
    await expect(repo.listEnabledSources([VALID_SOURCE_ID], 500)).resolves.toEqual([
      { id: VALID_SOURCE_ID, name: "EV Source", sourceType: "rss" },
    ]);

    await expect(repo.findRun("run-missing")).resolves.toBeNull();

    PipelineRunModel.findById.mockReturnValueOnce(queryChain({
      _id: "run-1",
      status: RunStatus.partial,
      startedAt: new Date("2026-09-10T10:00:00.000Z"),
      finishedAt: new Date("2026-09-10T10:02:00.000Z"),
      traceId: "trace-1",
      itemsIngested: 10,
      itemsNormalized: 8,
      duplicatesCount: 2,
      errorsCount: 1,
      summary: {
        sources: [
          null,
          { sourceId: "" },
          { sourceId: VALID_SOURCE_ID, errors: ["timeout"], skipped: false, outcome: "partial" },
          { sourceId: "src-2", errorsCount: 2, skipped: true, outcome: null },
        ],
      },
    }));
    PipelineLogModel.findOne.mockReturnValueOnce(queryChain({ step: "enrichment" }));

    const run = await repo.findRun("run-1");
    expect(run).toEqual({
      runId: "run-1",
      status: RunStatus.partial,
      startedAt: "2026-09-10T10:00:00.000Z",
      finishedAt: "2026-09-10T10:02:00.000Z",
      stage: "enrichment",
      traceId: "trace-1",
      counts: { itemsIngested: 10, itemsNormalized: 8, duplicates: 2, errors: 1 },
      sourceOutcomes: [
        { sourceId: VALID_SOURCE_ID, errorsCount: 1, skipped: false, outcome: "partial" },
        { sourceId: "src-2", errorsCount: 2, skipped: true, outcome: null },
      ],
    });

    PipelineOperationCommandModel.findOne
      .mockReturnValueOnce(queryChain({ commandId: "cmd-active" }))
      .mockReturnValueOnce(queryChain({ acceptedAt: new Date("2026-09-10T09:50:00.000Z") }));
    PipelineRunModel.findOne.mockReturnValueOnce(queryChain({ _id: "run-active" }));
    PipelineOperationCommandModel.countDocuments.mockReturnValueOnce(sessionCountResult(2));

    const snap = await repo.policySnapshot("actor-1", "2026-09-10T10:00:00.000Z");
    expect(snap).toEqual({
      activeCommandId: "cmd-active",
      activeRunId: "run-active",
      latestAcceptedAt: "2026-09-10T09:50:00.000Z",
      acceptedByActorLastHour: 2,
    });
  });

  it("evaluates acceptCommand outcomes including idempotency, policy gates, transaction commit, and duplicate-key recovery", async () => {
    const cmd = makeCommand();

    // Reused & idempotency_conflict
    const reusedCtx = await loadPipelineRepo({
      PipelineOperationCommandModel: { findOne: vi.fn(() => queryChain({ ...cmd, acceptedAt: new Date(cmd.acceptedAt) })) },
    });
    const reused = await reusedCtx.repo.acceptCommand({ command: cmd, cooldownSeconds: 300, rateLimitPerHour: 6 });
    expect(reused.outcome).toBe("reused");

    const conflict = await reusedCtx.repo.acceptCommand({
      command: makeCommand({ requestHash: "different-hash" }),
      cooldownSeconds: 300,
      rateLimitPerHour: 6,
    });
    expect(conflict).toEqual({ outcome: "idempotency_conflict" });

    // sources_invalid (invalid ObjectId or disabled source count mismatch)
    const invalidSrcCtx = await loadPipelineRepo();
    expect(await invalidSrcCtx.repo.acceptCommand({
      command: makeCommand({ sourceIds: ["not-valid"] }),
      cooldownSeconds: 300,
      rateLimitPerHour: 6,
    })).toEqual({ outcome: "sources_invalid" });

    invalidSrcCtx.SourceModel.countDocuments.mockReturnValueOnce(sessionCountResult(0));
    expect(await invalidSrcCtx.repo.acceptCommand({ command: cmd, cooldownSeconds: 300, rateLimitPerHour: 6 }))
      .toEqual({ outcome: "sources_invalid" });

    // active_conflict (command & run)
    const activeCmdCtx = await loadPipelineRepo({
      PipelineOperationCommandModel: {
        findOne: vi.fn(() => queryChain(null)),
        exists: vi.fn(() => sessionExistsResult({ _id: "1" })),
      },
    });
    expect(await activeCmdCtx.repo.acceptCommand({ command: cmd, cooldownSeconds: 300, rateLimitPerHour: 6 }))
      .toEqual({ outcome: "active_conflict" });

    const activeRunCtx = await loadPipelineRepo({
      PipelineRunModel: { exists: vi.fn(() => sessionExistsResult({ _id: "1" })) },
    });
    expect(await activeRunCtx.repo.acceptCommand({ command: cmd, cooldownSeconds: 300, rateLimitPerHour: 6 }))
      .toEqual({ outcome: "active_conflict" });

    // cooldown
    const cooldownCtx = await loadPipelineRepo({
      PipelineOperationCommandModel: {
        findOne: vi.fn(() => queryChain(null)),
        exists: vi.fn()
          .mockReturnValueOnce(sessionExistsResult(null))
          .mockReturnValueOnce(sessionExistsResult({ _id: "recent" })),
      },
    });
    expect(await cooldownCtx.repo.acceptCommand({ command: cmd, cooldownSeconds: 300, rateLimitPerHour: 6 }))
      .toEqual({ outcome: "cooldown" });

    // rate_limited
    const rateCtx = await loadPipelineRepo({
      PipelineOperationCommandModel: {
        findOne: vi.fn(() => queryChain(null)),
        exists: vi.fn(() => sessionExistsResult(null)),
        countDocuments: vi.fn(() => sessionCountResult(6)),
      },
    });
    expect(await rateCtx.repo.acceptCommand({ command: cmd, cooldownSeconds: 300, rateLimitPerHour: 6 }))
      .toEqual({ outcome: "rate_limited" });

    // accepted
    const okCtx = await loadPipelineRepo();
    const accepted = await okCtx.repo.acceptCommand({ command: cmd, cooldownSeconds: 300, rateLimitPerHour: 6 });
    expect(accepted).toEqual({ outcome: "accepted", command: cmd });
    expect(okCtx.PipelineOperationCommandModel.create).toHaveBeenCalledTimes(1);
    expect(okCtx.PipelineOperationAuditModel.create).toHaveBeenCalledTimes(1);
    expect(okCtx.EventOutboxModel.create).toHaveBeenCalledWith(
      [expect.objectContaining({ eventId: cmd.eventId, maxAttempts: 5 })],
      { session: okCtx.session },
    );

    // duplicate key race fallback -> reused / active_conflict / rethrow
    const dupErr = Object.assign(new Error("E11000"), { code: 11000 });
    const dupCtx = await loadPipelineRepo({
      PipelineOperationCommandModel: {
        findOne: vi.fn()
          .mockReturnValueOnce(queryChain(null))
          .mockReturnValueOnce(queryChain({ ...cmd, acceptedAt: new Date(cmd.acceptedAt) })),
        exists: vi.fn(() => sessionExistsResult(null)),
        countDocuments: vi.fn(() => sessionCountResult(0)),
        create: vi.fn(async () => {
          throw dupErr;
        }),
      },
    });
    expect((await dupCtx.repo.acceptCommand({ command: cmd, cooldownSeconds: 300, rateLimitPerHour: 6 })).outcome)
      .toBe("reused");

    const dupActiveCtx = await loadPipelineRepo({
      PipelineOperationCommandModel: {
        findOne: vi.fn(() => queryChain(null)),
        exists: vi.fn()
          .mockReturnValueOnce(sessionExistsResult(null))
          .mockReturnValueOnce(sessionExistsResult(null))
          .mockReturnValueOnce(sessionExistsResult({ _id: "active" })),
        countDocuments: vi.fn(() => sessionCountResult(0)),
        create: vi.fn(async () => {
          throw dupErr;
        }),
      },
    });
    expect(await dupActiveCtx.repo.acceptCommand({ command: cmd, cooldownSeconds: 300, rateLimitPerHour: 6 }))
      .toEqual({ outcome: "active_conflict" });

    const nonDupCtx = await loadPipelineRepo({
      PipelineOperationCommandModel: {
        findOne: vi.fn(() => queryChain(null)),
        exists: vi.fn(() => sessionExistsResult(null)),
        countDocuments: vi.fn(() => sessionCountResult(0)),
        create: vi.fn(async () => {
          throw new Error("write concern error");
        }),
      },
    });
    await expect(nonDupCtx.repo.acceptCommand({ command: cmd, cooldownSeconds: 300, rateLimitPerHour: 6 }))
      .rejects.toThrow("write concern error");
  });

  it("handles lookup helpers, audit rejections, stale-claim recovery, and run reconciliation", async () => {
    const cmd = makeCommand();
    const ctx = await loadPipelineRepo();

    ctx.PipelineOperationCommandModel.findOne.mockReturnValueOnce(queryChain({ ...cmd, acceptedAt: new Date(cmd.acceptedAt) }));
    expect(await ctx.repo.findCommand("cmd-1")).toMatchObject({ commandId: "cmd-1" });
    expect(await ctx.repo.findIdempotentCommand({ actorId: "a", operation: "trigger", idempotencyKey: "k" })).toBeNull();

    ctx.EventOutboxModel.findOne.mockReturnValueOnce(queryChain({ status: "dispatched" }));
    expect(await ctx.repo.deliveryStatus("evt-1")).toBe("dispatched");
    expect(await ctx.repo.deliveryStatus("evt-missing")).toBe("missing");

    await ctx.repo.recordRejectedDecision({
      actorId: "actor-1",
      clientId: "client-1",
      operation: "trigger",
      reasonCode: "cooldown",
      occurredAt: "2026-09-10T10:00:00.000Z",
    });
    expect(ctx.PipelineOperationAuditModel.create).toHaveBeenCalledWith(
      [expect.objectContaining({ decision: "rejected", reasonCode: "cooldown", commandId: null })],
      undefined,
    );

    // recoverStaleClaims: one with existing run, one without run
    ctx.PipelineOperationCommandModel.find.mockReturnValueOnce(queryChain([
      { commandId: "cmd-run", runId: "run-exists" },
      { commandId: "cmd-norun", runId: "run-missing" },
    ]));
    ctx.PipelineRunModel.findById
      .mockReturnValueOnce(queryChain({ _id: "run-exists", traceId: "trace-9" }))
      .mockReturnValueOnce(queryChain(null));
    ctx.PipelineOperationCommandModel.findOne
      .mockReturnValueOnce(queryChain({ ...cmd, commandId: "cmd-run", runId: "run-exists" }))
      .mockReturnValueOnce(queryChain({ ...cmd, commandId: "cmd-norun", runId: "run-missing" }));

    const recovered = await ctx.repo.recoverStaleClaims({ now: "2026-09-10T10:05:00.000Z", claimTtlMs: 60_000 });
    expect(recovered).toBe(2);

    // reconcileRuns: skip missing+non-dead, reconcile missing+dead, reconcile success, reconcile failed with code
    ctx.PipelineOperationCommandModel.find.mockReturnValueOnce(queryChain([
      { commandId: "cmd-skip", runId: "r0", eventId: "e0" },
      { commandId: "cmd-dead", runId: "r1", eventId: "e1" },
      { commandId: "cmd-ok", runId: "r2", eventId: "e2" },
      { commandId: "cmd-fail", runId: "r3", eventId: "e3" },
    ]));
    ctx.PipelineRunModel.findById
      .mockReturnValueOnce(queryChain(null))
      .mockReturnValueOnce(queryChain(null))
      .mockReturnValueOnce(queryChain({ status: "success", traceId: "t2" }))
      .mockReturnValueOnce(queryChain({ status: "failed", traceId: "t3", summary: { failure: { code: "custom_err" } } }));
    ctx.EventOutboxModel.findOne
      .mockReturnValueOnce(queryChain({ status: "pending" }))
      .mockReturnValueOnce(queryChain({ status: "dead" }));
    ctx.PipelineOperationCommandModel.findOne
      .mockReturnValueOnce(queryChain({ ...cmd, commandId: "cmd-dead", status: "accepted" }))
      .mockReturnValueOnce(queryChain({ ...cmd, commandId: "cmd-ok", status: "running" }))
      .mockReturnValueOnce(queryChain({ ...cmd, commandId: "cmd-fail", status: "running" }));

    const reconciled = await ctx.repo.reconcileRuns("2026-09-10T10:06:00.000Z");
    expect(reconciled).toBe(3);
  });

  it("claims next dispatchable command, rejects unavailable sources, and marks running or failed", async () => {
    const cmd = makeCommand();
    const ctx = await loadPipelineRepo();

    // No candidate
    expect(await ctx.repo.claimNext({ consumerId: "worker-1", now: "2026-09-10T10:00:00.000Z" })).toBeNull();

    // Candidate whose outbox is not dispatched
    ctx.PipelineOperationCommandModel.findOne.mockReturnValueOnce(queryChain(cmd));
    ctx.EventOutboxModel.findOne.mockReturnValueOnce(queryChain(null));
    expect(await ctx.repo.claimNext({ consumerId: "worker-1", now: "2026-09-10T10:00:00.000Z" })).toBeNull();

    // Candidate with unavailable sources -> fails and returns null
    ctx.PipelineOperationCommandModel.findOne.mockReturnValueOnce(queryChain(cmd));
    ctx.EventOutboxModel.findOne.mockReturnValueOnce(queryChain({ eventId: cmd.eventId }));
    ctx.SourceModel.countDocuments.mockReturnValueOnce(sessionCountResult(0));
    ctx.PipelineOperationCommandModel.findOneAndUpdate.mockReturnValueOnce(queryChain({ ...cmd, status: "failed", active: false }));
    expect(await ctx.repo.claimNext({ consumerId: "worker-1", now: "2026-09-10T10:00:00.000Z" })).toBeNull();
    expect(ctx.PipelineOperationAuditModel.create).toHaveBeenCalledWith(
      [expect.objectContaining({ decision: "failed", reasonCode: "pipeline_sources_unavailable" })],
      { session: ctx.session },
    );

    // Claim success
    ctx.PipelineOperationCommandModel.findOne.mockReturnValueOnce(queryChain(cmd));
    ctx.EventOutboxModel.findOne.mockReturnValueOnce(queryChain({ eventId: cmd.eventId }));
    ctx.SourceModel.countDocuments.mockReturnValueOnce(sessionCountResult(1));
    ctx.PipelineOperationCommandModel.findOneAndUpdate.mockReturnValueOnce(queryChain({
      ...cmd,
      status: "dispatching",
      dispatchAttempts: 1,
      acceptedAt: new Date(cmd.acceptedAt),
    }));
    const claimed = await ctx.repo.claimNext({ consumerId: "worker-1", now: "2026-09-10T10:00:00.000Z" });
    expect(claimed).toMatchObject({ commandId: "cmd-1", status: "dispatching", dispatchAttempts: 1 });

    // markRunning: missing command early return vs success
    ctx.PipelineOperationCommandModel.findOne.mockReturnValueOnce(queryChain(null));
    await ctx.repo.markRunning({ commandId: "cmd-1", consumerId: "worker-1", occurredAt: "2026-09-10T10:01:00.000Z" });

    ctx.PipelineOperationCommandModel.findOne.mockReturnValueOnce(queryChain(cmd));
    ctx.PipelineRunModel.findById.mockReturnValueOnce(queryChain({ traceId: "trace-42" }));
    await ctx.repo.markRunning({ commandId: "cmd-1", consumerId: "worker-1", occurredAt: "2026-09-10T10:01:00.000Z" });
    expect(ctx.PipelineOperationAuditModel.create).toHaveBeenLastCalledWith(
      [expect.objectContaining({ decision: "run_started", traceId: "trace-42" })],
      { session: ctx.session },
    );

    // markDispatchFailed: terminal vs non-terminal
    ctx.PipelineOperationCommandModel.findOne.mockReturnValueOnce(queryChain(cmd));
    await ctx.repo.markDispatchFailed({
      commandId: "cmd-1",
      consumerId: "worker-1",
      occurredAt: "2026-09-10T10:02:00.000Z",
      retryAt: "2026-09-10T10:03:00.000Z",
      terminal: false,
      failureCode: "temporary_error",
    });
    expect(ctx.PipelineOperationCommandModel.updateOne).toHaveBeenLastCalledWith(
      expect.any(Object),
      {
        $set: expect.objectContaining({ status: "accepted", active: true, failureCode: "temporary_error" }),
      },
      { session: ctx.session },
    );

    ctx.PipelineOperationCommandModel.findOne.mockReturnValueOnce(queryChain(cmd));
    await ctx.repo.markDispatchFailed({
      commandId: "cmd-1",
      consumerId: "worker-1",
      occurredAt: "2026-09-10T10:04:00.000Z",
      retryAt: "2026-09-10T10:05:00.000Z",
      terminal: true,
      failureCode: "fatal_error",
    });
    expect(ctx.PipelineOperationCommandModel.updateOne).toHaveBeenLastCalledWith(
      expect.any(Object),
      {
        $set: expect.objectContaining({ status: "failed", active: false, failureCode: "fatal_error" }),
      },
      { session: ctx.session },
    );
  });
});
