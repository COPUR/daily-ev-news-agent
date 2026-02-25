import crypto from "node:crypto";
import os from "node:os";
import { prisma } from "../db/client.js";
import { logger } from "../utils/logger.js";
import { formatError } from "../utils/errors.js";

const RUNTIME_LEASE_TABLE = "RuntimeLease";
let runtimeLeaseTableEnsured = false;

function nowIso(): string {
  return new Date().toISOString();
}

function addMs(iso: string, ttlMs: number): string {
  const base = new Date(iso).getTime();
  return new Date(base + ttlMs).toISOString();
}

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

function leaseOwnerId(): string {
  return `${process.env.HOSTNAME || os.hostname()}-${process.pid}`;
}

async function ensureRuntimeLeaseTable() {
  if (runtimeLeaseTableEnsured) return;
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS "${RUNTIME_LEASE_TABLE}" (
      "name" TEXT NOT NULL PRIMARY KEY,
      "ownerId" TEXT NOT NULL,
      "lockToken" TEXT NOT NULL,
      "acquiredAt" TEXT NOT NULL,
      "expiresAt" TEXT NOT NULL,
      "updatedAt" TEXT NOT NULL
    );
  `);
  await prisma.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "${RUNTIME_LEASE_TABLE}_expiresAt_idx"
    ON "${RUNTIME_LEASE_TABLE}" ("expiresAt");
  `);
  runtimeLeaseTableEnsured = true;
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
  task: () => Promise<T>;
};

async function tryAcquireLease(leaseNameRaw: string, ttlMsRaw: number): Promise<{
  acquired: boolean;
  leaseName: string;
  ownerId: string;
  lockToken: string | null;
  expiresAt: string | null;
}> {
  await ensureRuntimeLeaseTable();
  const leaseName = normalizeLeaseName(leaseNameRaw);
  const ttlMs = normalizeTtlMs(ttlMsRaw);
  const ownerId = leaseOwnerId();
  const lockToken = crypto.randomUUID();
  const acquiredAt = nowIso();
  const expiresAt = addMs(acquiredAt, ttlMs);

  const updatedCount = Number(
    await prisma.$executeRaw`
      UPDATE "RuntimeLease"
      SET "ownerId" = ${ownerId},
          "lockToken" = ${lockToken},
          "acquiredAt" = ${acquiredAt},
          "expiresAt" = ${expiresAt},
          "updatedAt" = ${acquiredAt}
      WHERE "name" = ${leaseName}
        AND "expiresAt" <= ${acquiredAt}
    `,
  );
  if (updatedCount > 0) {
    return { acquired: true, leaseName, ownerId, lockToken, expiresAt };
  }

  const insertedCount = Number(
    await prisma.$executeRaw`
      INSERT INTO "RuntimeLease" ("name", "ownerId", "lockToken", "acquiredAt", "expiresAt", "updatedAt")
      VALUES (${leaseName}, ${ownerId}, ${lockToken}, ${acquiredAt}, ${expiresAt}, ${acquiredAt})
      ON CONFLICT ("name") DO NOTHING
    `,
  );
  if (insertedCount > 0) {
    return { acquired: true, leaseName, ownerId, lockToken, expiresAt };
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
  await ensureRuntimeLeaseTable();
  await prisma.$executeRaw`
    DELETE FROM "RuntimeLease"
    WHERE "name" = ${leaseName}
      AND "lockToken" = ${lockToken}
  `;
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
      ownerId: leaseOwnerId(),
      lockToken: null,
      expiresAt: null,
      reason: "ok",
      result,
    };
  }

  const lease = await tryAcquireLease(leaseName, ttlMs);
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
