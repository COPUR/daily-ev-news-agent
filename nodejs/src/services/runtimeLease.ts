import crypto from "node:crypto";
import os from "node:os";
import { RuntimeLeaseModel } from "../infrastructure/mongodb/models.js";
import { logger } from "../utils/logger.js";
import { formatError } from "../utils/errors.js";

function normalizeLeaseName(raw: string): string {
  const value = String(raw || "").trim();
  if (!value) {
    throw new Error("leaseName is required");
  }
  if (!/^[a-zA-Z0-9:_\-/]{3,180}$/.test(value)) {
    throw new Error("leaseName contains invalid characters");
  }
  return value;
}

function normalizeTtlMs(value: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return 60_000;
  return Math.max(10_000, Math.min(Math.floor(parsed), 24 * 60 * 60 * 1000));
}

function leaseOwnerId(override?: string): string {
  const custom = String(override || "").trim();
  if (custom) return custom;
  return `${process.env.HOSTNAME || os.hostname()}-${process.pid}`;
}

export type RuntimeLeaseExecutionResult<T> = {
  acquired: boolean;
  leaseName: string;
  ownerId: string;
  lockToken: string | null;
  expiresAt: string | null;
  reason: "ok" | "lease_not_acquired";
  result: T | null;
};

export type RunWithRuntimeLeaseInput<T> = {
  leaseName: string;
  ttlMs: number;
  enabled?: boolean;
  ownerId?: string;
  task: () => Promise<T>;
};

async function tryAcquireLease(
  leaseNameRaw: string,
  ttlMsRaw: number,
  ownerIdOverride?: string,
): Promise<{
  acquired: boolean;
  leaseName: string;
  ownerId: string;
  lockToken: string | null;
  expiresAt: string | null;
}> {
  const leaseName = normalizeLeaseName(leaseNameRaw);
  const ttlMs = normalizeTtlMs(ttlMsRaw);
  const ownerId = leaseOwnerId(ownerIdOverride);
  const lockToken = crypto.randomUUID();
  const acquiredAt = new Date();
  const expiresAtDate = new Date(acquiredAt.getTime() + ttlMs);
  try {
    const lease = await RuntimeLeaseModel.findOneAndUpdate(
      { name: leaseName, $or: [{ expiresAt: { $lte: acquiredAt } }, { ownerId, lockToken }] },
      { $set: { ownerId, lockToken, acquiredAt, expiresAt: expiresAtDate, updatedAt: acquiredAt }, $setOnInsert: { name: leaseName } },
      { upsert: true, returnDocument: "after", writeConcern: { w: "majority", j: true } },
    ).lean();
    if (lease) return { acquired: true, leaseName, ownerId, lockToken, expiresAt: expiresAtDate.toISOString() };
  } catch (error) {
    if (!(error && typeof error === "object" && "code" in error && Number((error as { code?: unknown }).code) === 11000)) throw error;
  }

  return {
    acquired: false,
    leaseName,
    ownerId,
    lockToken: null,
    expiresAt: null,
  };
}

async function releaseLease(leaseNameRaw: string, lockToken: string | null) {
  if (!lockToken) return;
  const leaseName = normalizeLeaseName(leaseNameRaw);
  await RuntimeLeaseModel.deleteOne({ name: leaseName, lockToken }, { writeConcern: { w: "majority", j: true } });
}

export async function runWithRuntimeLease<T>(
  input: RunWithRuntimeLeaseInput<T>,
): Promise<RuntimeLeaseExecutionResult<T>> {
  const leaseName = normalizeLeaseName(input.leaseName);
  const ttlMs = normalizeTtlMs(input.ttlMs);
  const enabled = input.enabled !== false;

  if (!enabled) {
    const result = await input.task();
    return {
      acquired: true,
      leaseName,
      ownerId: leaseOwnerId(input.ownerId),
      lockToken: null,
      expiresAt: null,
      reason: "ok",
      result,
    };
  }

  const lease = await tryAcquireLease(leaseName, ttlMs, input.ownerId);
  if (!lease.acquired) {
    logger.warn(
      {
        leaseName: lease.leaseName,
        ownerId: lease.ownerId,
      },
      "runtime_lease_not_acquired",
    );
    return {
      acquired: false,
      leaseName: lease.leaseName,
      ownerId: lease.ownerId,
      lockToken: null,
      expiresAt: null,
      reason: "lease_not_acquired",
      result: null,
    };
  }

  try {
    const result = await input.task();
    return {
      acquired: true,
      leaseName: lease.leaseName,
      ownerId: lease.ownerId,
      lockToken: lease.lockToken,
      expiresAt: lease.expiresAt,
      reason: "ok",
      result,
    };
  } catch (error) {
    logger.error(
      {
        leaseName: lease.leaseName,
        ownerId: lease.ownerId,
        error: formatError(error),
      },
      "runtime_lease_task_failed",
    );
    throw error;
  } finally {
    try {
      await releaseLease(lease.leaseName, lease.lockToken);
    } catch (error) {
      logger.warn(
        {
          leaseName: lease.leaseName,
          ownerId: lease.ownerId,
          error: formatError(error),
        },
        "runtime_lease_release_failed",
      );
    }
  }
}
