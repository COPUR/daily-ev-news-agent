import { describe, expect, it, vi } from "vitest";
import { EDITORIAL_RECOMMENDATION_TASK_ID } from "../src/services/editorialHarness/contracts.js";
import type { EditorialHarnessLedgerPort } from "../src/services/editorialHarness/ports.js";
import {
  EditorialHarnessSecretError,
  ScopedSecretLeaseManager,
  harnessScopeForProvider,
  redactSecretLeaseMetadata,
  type HarnessSecretStorePort,
} from "../src/services/editorialHarness/secretStore.js";
import { EditorialShadowRunner } from "../src/services/editorialHarness/shadowRunner.js";
import {
  InMemoryHarnessSecretStoreAdapter,
  OpenBaoHarnessSecretStoreAdapter,
  createHarnessSecretManagerFromEnv,
} from "../src/infrastructure/security/harnessSecretStore.js";
import type { LlmGatewayPort, LlmGatewayTaskRequest, LlmGatewayTaskResponse } from "../src/services/llmGateway/index.js";

function gatewayStub(): Pick<LlmGatewayPort, "executeTask"> & { executeTask: ReturnType<typeof vi.fn> } {
  return {
    executeTask: vi.fn(async (request: LlmGatewayTaskRequest): Promise<LlmGatewayTaskResponse> => ({
      provider: request.provider,
      endpointUrl: "http://llm.internal",
      model: request.model || "editorial-test-model",
      durationMs: 8,
      request: {},
      response: {},
      content: JSON.stringify({
        decision: "review",
        headline: "Scoped secret test",
        summary: "Summary 1",
        rationale: "Validated.",
        evidenceQuotes: ["Summary 1"],
        citedSourceUrls: ["https://example.com/1"],
        confidence: 0.9,
      }),
      reasoning: null,
      task: {
        id: EDITORIAL_RECOMMENDATION_TASK_ID,
        toolMode: "none",
        allowedToolNames: [],
      },
    })),
  };
}

function ledgerStub(): EditorialHarnessLedgerPort & { startRun: ReturnType<typeof vi.fn> } {
  return {
    startRun: vi.fn(async () => ({ id: "harness-run-secret-1", startedAt: new Date() })),
    appendStep: vi.fn(async () => undefined),
    completeRun: vi.fn(async () => undefined),
    failRun: vi.fn(async () => undefined),
    recordEvaluation: vi.fn(async () => undefined),
  };
}

describe("ScopedSecretLeaseManager (HARN-012)", () => {
  it("maps allowed LLM providers to scoped secret identifiers", () => {
    expect(harnessScopeForProvider("openai")).toBe("llm:openai");
    expect(harnessScopeForProvider("local")).toBe("llm:local");
    expect(harnessScopeForProvider("anthropic")).toBe("llm:anthropic");
  });

  it("acquires a scoped short-lived lease and reuses it idempotently until expiry skew", async () => {
    let nowMs = Date.parse("2026-12-31T12:00:00.000Z");
    const store = new InMemoryHarnessSecretStoreAdapter({
      now: () => nowMs,
      secretsByScope: { "llm:openai": "sk-ephemeral-1" },
    });
    const manager = new ScopedSecretLeaseManager(store, {
      workerId: "editorial-harness-worker",
      maxTtlSeconds: 900,
      defaultTtlSeconds: 120,
      refreshSkewMs: 5_000,
      now: () => nowMs,
    });

    const first = await manager.acquireForTask({
      taskId: EDITORIAL_RECOMMENDATION_TASK_ID,
      provider: "openai",
      correlationId: "corr-1",
    });
    nowMs += 60_000;
    const second = await manager.acquireForTask({
      taskId: EDITORIAL_RECOMMENDATION_TASK_ID,
      provider: "openai",
      correlationId: "corr-2",
    });

    expect(first.leaseId).toBe(second.leaseId);
    expect(first.secretValue).toBe("sk-ephemeral-1");
    expect(store.issuedLeaseCount()).toBe(1);

    // Advance into refresh skew window -> re-acquires fresh lease
    nowMs += 56_000;
    const refreshed = await manager.acquireForTask({
      taskId: EDITORIAL_RECOMMENDATION_TASK_ID,
      provider: "openai",
      correlationId: "corr-3",
    });
    expect(refreshed.leaseId).not.toBe(first.leaseId);
    expect(store.issuedLeaseCount()).toBe(2);
  });

  it("rejects unauthorized scopes, cross-provider scopes, and out-of-bounds TTLs", async () => {
    const store = new InMemoryHarnessSecretStoreAdapter({
      secretsByScope: { "llm:openai": "sk-ephemeral-1" },
    });
    const manager = new ScopedSecretLeaseManager(store, {
      workerId: "editorial-harness-worker",
      maxTtlSeconds: 600,
    });

    await expect(
      manager.acquireForTask({
        taskId: EDITORIAL_RECOMMENDATION_TASK_ID,
        provider: "openai",
        scope: "publishing:x" as never,
        correlationId: "corr-unauth",
      }),
    ).rejects.toThrow(EditorialHarnessSecretError);

    await expect(
      manager.acquireForTask({
        taskId: EDITORIAL_RECOMMENDATION_TASK_ID,
        provider: "openai",
        scope: "llm:anthropic",
        correlationId: "corr-cross",
      }),
    ).rejects.toThrow(EditorialHarnessSecretError);

    await expect(
      manager.acquireForTask({
        taskId: EDITORIAL_RECOMMENDATION_TASK_ID,
        provider: "openai",
        correlationId: "corr-ttl-high",
        ttlSeconds: 3600,
      }),
    ).rejects.toThrow(EditorialHarnessSecretError);

    await expect(
      manager.acquireForTask({
        taskId: EDITORIAL_RECOMMENDATION_TASK_ID,
        provider: "openai",
        correlationId: "corr-ttl-zero",
        ttlSeconds: 0,
      }),
    ).rejects.toThrow(EditorialHarnessSecretError);

    expect(manager.activeLeaseCount()).toBe(0);
    expect(store.issuedLeaseCount()).toBe(0);
  });

  it("rejects misconfigured backend responses that escalate scope or exceed max TTL", async () => {
    const nowMs = Date.parse("2026-12-31T12:00:00.000Z");
    const badStore: HarnessSecretStorePort = {
      storeKind: "managed_store",
      async acquireScopedSecret() {
        return {
          leaseId: "lease-too-long",
          scope: "llm:openai",
          provider: "openai",
          secretValue: "sk-long-lived",
          issuedAt: new Date(nowMs),
          expiresAt: new Date(nowMs + 24 * 3600 * 1000),
          renewable: false,
          storeKind: "managed_store",
        };
      },
      async revokeLease() {},
    };
    const manager = new ScopedSecretLeaseManager(badStore, {
      workerId: "editorial-harness-worker",
      maxTtlSeconds: 600,
      now: () => nowMs,
    });

    await expect(
      manager.acquireForTask({
        taskId: EDITORIAL_RECOMMENDATION_TASK_ID,
        provider: "openai",
        correlationId: "corr-bad-backend",
        ttlSeconds: 120,
      }),
    ).rejects.toThrow(EditorialHarnessSecretError);
    expect(manager.activeLeaseCount()).toBe(0);
  });

  it("revokes active leases and redacts lease metadata without leaking secret values", async () => {
    const store = new InMemoryHarnessSecretStoreAdapter({
      secretsByScope: { "llm:openai": "sk-top-secret-xyz" },
    });
    const manager = new ScopedSecretLeaseManager(store, {
      workerId: "editorial-harness-worker",
    });

    const lease = await manager.acquireForTask({
      taskId: EDITORIAL_RECOMMENDATION_TASK_ID,
      provider: "openai",
      correlationId: "corr-revoke",
    });
    const redacted = redactSecretLeaseMetadata(lease);
    expect(JSON.stringify(redacted)).not.toContain("sk-top-secret-xyz");
    expect(redacted.secretLeaseId).toBe(lease.leaseId);
    expect(redacted.secretScope).toBe("llm:openai");

    await manager.revokeAll();
    expect(manager.activeLeaseCount()).toBe(0);
    expect(store.revokedLeaseIds()).toContain(lease.leaseId);
  });

  it("enforces constructor policy bounds, task revocation, expiry eviction, and strict backend lease validation", async () => {
    let nowMs = Date.parse("2026-12-31T12:00:00.000Z");
    const store = new InMemoryHarnessSecretStoreAdapter({
      now: () => nowMs,
      secretsByScope: { "llm:openai": "sk-test-edge" },
    });

    expect(() => harnessScopeForProvider("unknown" as never)).toThrow(EditorialHarnessSecretError);
    expect(() => new ScopedSecretLeaseManager(store, { workerId: "   " })).toThrow(EditorialHarnessSecretError);
    expect(() => new ScopedSecretLeaseManager(store, { workerId: "w1", maxTtlSeconds: 5 })).toThrow(EditorialHarnessSecretError);
    expect(() => new ScopedSecretLeaseManager(store, { workerId: "w1", maxTtlSeconds: 120, defaultTtlSeconds: 200 })).toThrow(
      EditorialHarnessSecretError,
    );

    const manager = new ScopedSecretLeaseManager(store, {
      workerId: "w1",
      defaultTtlSeconds: 60,
      now: () => nowMs,
    });
    const lease = await manager.acquireForTask({
      taskId: EDITORIAL_RECOMMENDATION_TASK_ID,
      provider: "openai",
      correlationId: "corr-task-rev",
    });
    await manager.revokeForTask(EDITORIAL_RECOMMENDATION_TASK_ID, "openai");
    await manager.revokeForTask(EDITORIAL_RECOMMENDATION_TASK_ID, "openai");
    expect(store.revokedLeaseIds()).toContain(lease.leaseId);

    await manager.acquireForTask({
      taskId: EDITORIAL_RECOMMENDATION_TASK_ID,
      provider: "openai",
      correlationId: "corr-evict",
    });
    nowMs += 65_000;
    expect(manager.activeLeaseCount()).toBe(0);

    const invalidLeaseCases: Array<Partial<Parameters<HarnessSecretStorePort["acquireScopedSecret"]>[0]> & { lease: unknown }> = [
      { lease: null },
      { lease: { leaseId: "", scope: "llm:openai", provider: "openai", secretValue: "s", issuedAt: new Date(nowMs), expiresAt: new Date(nowMs + 60_000), renewable: false, storeKind: "managed_store" } },
      { lease: { leaseId: "l1", scope: "llm:openai", provider: "openai", secretValue: "  ", issuedAt: new Date(nowMs), expiresAt: new Date(nowMs + 60_000), renewable: false, storeKind: "managed_store" } },
      { lease: { leaseId: "l2", scope: "llm:anthropic", provider: "openai", secretValue: "s", issuedAt: new Date(nowMs), expiresAt: new Date(nowMs + 60_000), renewable: false, storeKind: "managed_store" } },
      { lease: { leaseId: "l3", scope: "llm:openai", provider: "openai", secretValue: "s", issuedAt: new Date(nowMs), expiresAt: new Date(nowMs - 1_000), renewable: false, storeKind: "managed_store" } },
    ];
    for (const item of invalidLeaseCases) {
      const badStore: HarnessSecretStorePort = {
        storeKind: "managed_store",
        async acquireScopedSecret() {
          return item.lease as never;
        },
        async revokeLease() {},
      };
      const badManager = new ScopedSecretLeaseManager(badStore, { workerId: "w1", now: () => nowMs });
      await expect(
        badManager.acquireForTask({
          taskId: EDITORIAL_RECOMMENDATION_TASK_ID,
          provider: "openai",
          correlationId: "corr-invalid-lease",
        }),
      ).rejects.toThrow(EditorialHarnessSecretError);
    }
  });
});

describe("OpenBaoHarnessSecretStoreAdapter (HARN-012)", () => {
  it("acquires and revokes scoped short-lived secrets over HTTP without leaking tokens", async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const urlStr = String(url);
      if (urlStr.includes("/v1/sys/leases/revoke")) {
        return new Response(null, { status: 204 });
      }
      expect(init?.method).toBe("POST");
      expect((init?.headers as Record<string, string>)["X-Vault-Token"]).toBe("bao-worker-token");
      return new Response(
        JSON.stringify({
          lease_id: "ai-harness/creds/editorial-harness-worker/abc123",
          lease_duration: 180,
          renewable: true,
          data: {
            api_key: "sk-openbao-ephemeral-123",
            scope: "llm:openai",
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const adapter = new OpenBaoHarnessSecretStoreAdapter({
      baseUrl: "https://vault.internal:8200",
      token: "bao-worker-token",
      mountPath: "v1/ai-harness",
      role: "editorial-harness-worker",
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const lease = await adapter.acquireScopedSecret({
      workerId: "editorial-harness-worker",
      taskId: EDITORIAL_RECOMMENDATION_TASK_ID,
      provider: "openai",
      scope: "llm:openai",
      correlationId: "corr-bao-1",
      ttlSeconds: 180,
    });

    expect(lease.leaseId).toBe("ai-harness/creds/editorial-harness-worker/abc123");
    expect(lease.secretValue).toBe("sk-openbao-ephemeral-123");
    expect(lease.storeKind).toBe("managed_store");

    await adapter.revokeLease(lease.leaseId);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("fails closed on non-HTTPS remote URLs, missing credentials, or HTTP errors", async () => {
    expect(
      () =>
        new OpenBaoHarnessSecretStoreAdapter({
          baseUrl: "http://vault.remote.example:8200",
          token: "tok",
        }),
    ).toThrow(EditorialHarnessSecretError);

    expect(
      () =>
        new OpenBaoHarnessSecretStoreAdapter({
          baseUrl: "https://vault.internal:8200",
          token: "",
        }),
    ).toThrow(EditorialHarnessSecretError);

    const failingAdapter = new OpenBaoHarnessSecretStoreAdapter({
      baseUrl: "http://127.0.0.1:8200",
      token: "tok-secret-never-logged",
      fetchImpl: vi.fn(async () => new Response("denied", { status: 403 })) as unknown as typeof fetch,
    });

    await expect(
      failingAdapter.acquireScopedSecret({
        workerId: "editorial-harness-worker",
        taskId: EDITORIAL_RECOMMENDATION_TASK_ID,
        provider: "openai",
        scope: "llm:openai",
        correlationId: "corr-bao-fail",
        ttlSeconds: 120,
      }),
    ).rejects.toSatisfy((err: unknown) => {
      return err instanceof EditorialHarnessSecretError && !err.message.includes("tok-secret-never-logged");
    });
  });

  it("builds manager from twelve-factor env config and returns null when disabled", () => {
    expect(createHarnessSecretManagerFromEnv({ AI_HARNESS_SECRET_STORE_MODE: "disabled" })).toBeNull();
    const memoryMgr = createHarnessSecretManagerFromEnv({
      AI_HARNESS_SECRET_STORE_MODE: "memory",
      AI_HARNESS_SECRET_TTL_SECONDS: 180,
      AI_HARNESS_SECRET_STORE_ROLE: "editorial-harness-worker",
    });
    expect(memoryMgr).toBeInstanceOf(ScopedSecretLeaseManager);

    const openBaoMgr = createHarnessSecretManagerFromEnv({
      AI_HARNESS_SECRET_STORE_MODE: "openbao",
      AI_HARNESS_SECRET_STORE_URL: "https://vault.internal:8200",
      AI_HARNESS_SECRET_STORE_TOKEN: "bao-token",
      AI_HARNESS_SECRET_STORE_MOUNT: "v1/ai-harness",
      AI_HARNESS_SECRET_STORE_ROLE: "editorial-harness-worker",
      AI_HARNESS_SECRET_TTL_SECONDS: 120,
    });
    expect(openBaoMgr).toBeInstanceOf(ScopedSecretLeaseManager);
  });

  it("handles malformed URLs, transport failures, non-JSON responses, revoke failures, and unprovisioned in-memory scopes", async () => {
    expect(
      () => new OpenBaoHarnessSecretStoreAdapter({ baseUrl: "not-a-url", token: "tok" }),
    ).toThrow(EditorialHarnessSecretError);
    expect(
      () => new OpenBaoHarnessSecretStoreAdapter({ baseUrl: "https://user:pass@vault.internal:8200", token: "tok" }),
    ).toThrow(EditorialHarnessSecretError);

    const transportErrorAdapter = new OpenBaoHarnessSecretStoreAdapter({
      baseUrl: "https://vault.internal:8200",
      token: "tok",
      fetchImpl: vi.fn(async () => {
        throw new Error("ECONNREFUSED");
      }) as unknown as typeof fetch,
    });
    await expect(
      transportErrorAdapter.acquireScopedSecret({
        workerId: "w1",
        taskId: EDITORIAL_RECOMMENDATION_TASK_ID,
        provider: "openai",
        scope: "llm:openai",
        correlationId: "c1",
        ttlSeconds: 60,
      }),
    ).rejects.toThrow(EditorialHarnessSecretError);

    const nonJsonAdapter = new OpenBaoHarnessSecretStoreAdapter({
      baseUrl: "https://vault.internal:8200",
      token: "tok",
      fetchImpl: vi.fn(async () => new Response("not-json", { status: 200 })) as unknown as typeof fetch,
    });
    await expect(
      nonJsonAdapter.acquireScopedSecret({
        workerId: "w1",
        taskId: EDITORIAL_RECOMMENDATION_TASK_ID,
        provider: "openai",
        scope: "llm:openai",
        correlationId: "c2",
        ttlSeconds: 60,
      }),
    ).rejects.toThrow(EditorialHarnessSecretError);

    const missingFieldsAdapter = new OpenBaoHarnessSecretStoreAdapter({
      baseUrl: "https://vault.internal:8200",
      token: "tok",
      fetchImpl: vi.fn(async () => new Response(JSON.stringify({ lease_id: "" }), { status: 200 })) as unknown as typeof fetch,
    });
    await expect(
      missingFieldsAdapter.acquireScopedSecret({
        workerId: "w1",
        taskId: EDITORIAL_RECOMMENDATION_TASK_ID,
        provider: "openai",
        scope: "llm:openai",
        correlationId: "c3",
        ttlSeconds: 60,
      }),
    ).rejects.toThrow(EditorialHarnessSecretError);

    const revokeFailAdapter = new OpenBaoHarnessSecretStoreAdapter({
      baseUrl: "https://vault.internal:8200",
      token: "tok",
      fetchImpl: vi.fn(async () => new Response("err", { status: 500 })) as unknown as typeof fetch,
    });
    await expect(revokeFailAdapter.revokeLease("lease-1")).rejects.toThrow(EditorialHarnessSecretError);

    const memStore = new InMemoryHarnessSecretStoreAdapter();
    await expect(
      memStore.acquireScopedSecret({
        workerId: "w1",
        taskId: EDITORIAL_RECOMMENDATION_TASK_ID,
        provider: "openai",
        scope: "llm:openai",
        correlationId: "c4",
        ttlSeconds: 60,
      }),
    ).rejects.toThrow(EditorialHarnessSecretError);

    memStore.setAvailable(false);
    await expect(
      memStore.acquireScopedSecret({
        workerId: "w1",
        taskId: EDITORIAL_RECOMMENDATION_TASK_ID,
        provider: "openai",
        scope: "llm:openai",
        correlationId: "c5",
        ttlSeconds: 60,
      }),
    ).rejects.toThrow(EditorialHarnessSecretError);
  });
});

describe("EditorialShadowRunner secret-store integration", () => {
  it("passes scoped lease secret to gateway and never falls back to env when store mode is enabled without manager", async () => {
    const gateway = gatewayStub();
    const ledger = ledgerStub();
    const runnerWithoutManager = new EditorialShadowRunner(gateway, ledger, () => ({
      mode: "observe",
      provider: "openai",
      model: "gpt-4o-mini",
      timeoutMs: 1_000,
      maxArticles: 1,
      circuitFailureThreshold: 3,
      circuitCooldownMs: 60_000,
      secretStoreMode: "openbao",
      secretTtlSeconds: 120,
    }));

    await runnerWithoutManager.observe({
      pipelineRunId: "pipeline-no-mgr",
      articles: [
        {
          articleId: "000000000000000000000032",
          title: "Article 1",
          summary: "Summary 1",
          fallbackText: null,
          url: "https://example.com/1",
          topic: "EV",
          language: "en",
        },
      ],
    });
    expect(gateway.executeTask).not.toHaveBeenCalled();

    const store = new InMemoryHarnessSecretStoreAdapter({
      secretsByScope: { "llm:openai": "sk-scoped-worker-key" },
    });
    const manager = new ScopedSecretLeaseManager(store, { workerId: "editorial-harness-worker" });
    const runnerWithManager = new EditorialShadowRunner(
      gateway,
      ledger,
      () => ({
        mode: "observe",
        provider: "openai",
        model: "gpt-4o-mini",
        timeoutMs: 1_000,
        maxArticles: 1,
        circuitFailureThreshold: 3,
        circuitCooldownMs: 60_000,
        secretStoreMode: "memory",
        secretTtlSeconds: 120,
      }),
      manager,
    );

    await runnerWithManager.observe({
      pipelineRunId: "pipeline-with-mgr",
      articles: [
        {
          articleId: "000000000000000000000032",
          title: "Article 1",
          summary: "Summary 1",
          fallbackText: null,
          url: "https://example.com/1",
          topic: "EV",
          language: "en",
        },
      ],
    });

    expect(gateway.executeTask).toHaveBeenCalledTimes(1);
    expect(gateway.executeTask).toHaveBeenCalledWith(
      expect.objectContaining({ apiKey: "sk-scoped-worker-key" }),
    );
    expect(ledger.startRun).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          secretScope: "llm:openai",
          secretStoreKind: "memory",
        }),
      }),
    );
  });
});
