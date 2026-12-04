import { beforeEach, describe, expect, it, vi } from "vitest";

type StoredLease = {
  name: string;
  ownerId: string;
  lockToken: string;
  acquiredAt: Date;
  expiresAt: Date;
  updatedAt: Date;
};

function createInMemoryLeaseModel() {
  const leases = new Map<string, StoredLease>();

  const findOneAndUpdate = vi.fn(
    (
      filter: { name: string; $or?: Array<{ expiresAt?: { $lte: Date }; ownerId?: string; lockToken?: string }> },
      update: { $set: Omit<StoredLease, "name">; $setOnInsert?: { name: string } },
    ) => ({
      lean: async () => {
        const existing = leases.get(filter.name);
        if (!existing) {
          const created: StoredLease = {
            name: filter.name,
            ...update.$set,
          };
          leases.set(filter.name, created);
          return { ...created };
        }
        const orClauses = filter.$or || [];
        const canReplace = orClauses.some((clause) => {
          if (clause.expiresAt?.$lte) {
            return existing.expiresAt.getTime() <= clause.expiresAt.$lte.getTime();
          }
          if (clause.ownerId && clause.lockToken) {
            return existing.ownerId === clause.ownerId && existing.lockToken === clause.lockToken;
          }
          return false;
        });
        if (!canReplace) {
          throw Object.assign(new Error("E11000 duplicate key error collection: runtime_leases"), { code: 11000 });
        }
        const updated: StoredLease = {
          name: filter.name,
          ...update.$set,
        };
        leases.set(filter.name, updated);
        return { ...updated };
      },
    }),
  );

  const deleteOne = vi.fn(async (filter: { name: string; lockToken: string }) => {
    const existing = leases.get(filter.name);
    if (existing && existing.lockToken === filter.lockToken) {
      leases.delete(filter.name);
      return { deletedCount: 1 };
    }
    return { deletedCount: 0 };
  });

  return { leases, findOneAndUpdate, deleteOne };
}

async function loadLeaseModule(model: ReturnType<typeof createInMemoryLeaseModel>) {
  vi.resetModules();
  vi.doMock("../src/infrastructure/mongodb/models.js", () => ({
    RuntimeLeaseModel: {
      findOneAndUpdate: model.findOneAndUpdate,
      deleteOne: model.deleteOne,
    },
  }));
  return import("../src/services/runtimeLease.js");
}

describe("multi-worker runtime lease mutual exclusion & fencing", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("prevents concurrent second worker acquisition and protects active lease against stale lockToken release", async () => {
    const model = createInMemoryLeaseModel();
    const { runWithRuntimeLease } = await loadLeaseModule(model);

    let releaseWorker1!: () => void;
    const worker1Gate = new Promise<void>((resolve) => {
      releaseWorker1 = resolve;
    });

    const worker1Promise = runWithRuntimeLease({
      leaseName: "news_source_worker",
      ttlMs: 30_000,
      ownerId: "pod-worker-a",
      task: async () => {
        await worker1Gate;
        return "worker-a-done";
      },
    });

    await vi.waitFor(() => expect(model.leases.has("news_source_worker")).toBe(true));
    const worker1Token = model.leases.get("news_source_worker")!.lockToken;

    const worker2Result = await runWithRuntimeLease({
      leaseName: "news_source_worker",
      ttlMs: 30_000,
      ownerId: "pod-worker-b",
      task: async () => "should-not-run",
    });

    expect(worker2Result).toMatchObject({
      acquired: false,
      leaseName: "news_source_worker",
      ownerId: "pod-worker-b",
      lockToken: null,
      reason: "lease_not_acquired",
      result: null,
    });

    // Simulate expired lease takeover by worker B while worker A is paused/delayed
    model.leases.get("news_source_worker")!.expiresAt = new Date(Date.now() - 1_000);
    let releaseWorker2AfterTakeover!: () => void;
    const worker2TakeoverGate = new Promise<void>((resolve) => {
      releaseWorker2AfterTakeover = resolve;
    });
    const worker2Takeover = runWithRuntimeLease({
      leaseName: "news_source_worker",
      ttlMs: 30_000,
      ownerId: "pod-worker-b",
      task: async () => {
        await worker2TakeoverGate;
        return "worker-b-took-over";
      },
    });

    await vi.waitFor(() => expect(model.leases.get("news_source_worker")?.ownerId).toBe("pod-worker-b"));
    const worker2Token = model.leases.get("news_source_worker")!.lockToken;
    expect(worker2Token).not.toBe(worker1Token);

    // Worker A finishes late and attempts deleteOne with its stale lockToken -> must NOT delete Worker B's lease
    releaseWorker1();
    const worker1Result = await worker1Promise;
    expect(worker1Result.acquired).toBe(true);
    expect(model.leases.get("news_source_worker")?.lockToken).toBe(worker2Token);

    releaseWorker2AfterTakeover();
    await expect(worker2Takeover).resolves.toMatchObject({
      acquired: true,
      ownerId: "pod-worker-b",
      result: "worker-b-took-over",
    });
    expect(model.leases.size).toBe(0);
  });

  it("releases lease on task failure, tolerates release error, and supports disabled mode", async () => {
    const model = createInMemoryLeaseModel();
    const { runWithRuntimeLease } = await loadLeaseModule(model);

    await expect(runWithRuntimeLease({
      leaseName: "cpo_pipeline_sources",
      ttlMs: 1_000, // clamped to min 10_000
      ownerId: "pod-worker-a",
      task: async () => {
        throw new Error("boom");
      },
    })).rejects.toThrow("boom");
    expect(model.leases.size).toBe(0);

    model.deleteOne.mockRejectedValueOnce(new Error("transient_network_drop"));
    await expect(runWithRuntimeLease({
      leaseName: "cpo_pipeline_sources",
      ttlMs: Number.NaN,
      task: async () => "ok-despite-release-warning",
    })).resolves.toMatchObject({
      acquired: true,
      reason: "ok",
      result: "ok-despite-release-warning",
    });

    await expect(runWithRuntimeLease({
      leaseName: "news_source_worker",
      ttlMs: 30_000,
      enabled: false,
      ownerId: "pod-worker-bypass",
      task: async () => 42,
    })).resolves.toMatchObject({
      acquired: true,
      ownerId: "pod-worker-bypass",
      lockToken: null,
      result: 42,
    });
  });

  it("rejects empty or invalid lease names", async () => {
    const model = createInMemoryLeaseModel();
    const { runWithRuntimeLease } = await loadLeaseModule(model);

    await expect(runWithRuntimeLease({
      leaseName: "   ",
      ttlMs: 10_000,
      task: async () => null,
    })).rejects.toThrow(/leaseName is required/);

    await expect(runWithRuntimeLease({
      leaseName: "invalid$lease",
      ttlMs: 10_000,
      task: async () => null,
    })).rejects.toThrow(/invalid characters/);
  });
});
