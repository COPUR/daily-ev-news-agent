import { createSeedSnapshot } from "./domain.js";
import {
  LEARNING_PLATFORMS,
  SUBDOMAIN_LEARNING_LIMITS,
  type LearningLoopRunResult,
  type LearningPlatform,
  type QuarantinedEngagementSample,
  type SubdomainLearningOutboxEvent,
  type SubdomainWeightSnapshot,
} from "./types.js";
import type {
  SubdomainLearningOutboxPort,
  SubdomainLearningRepositoryPort,
} from "./ports.js";

export function createInMemorySubdomainLearningPorts() {
  const historyByPlatform = new Map<LearningPlatform, SubdomainWeightSnapshot[]>();
  const seedTime = new Date("2026-12-01T00:00:00.000Z");
  for (const platform of LEARNING_PLATFORMS) {
    historyByPlatform.set(platform, [createSeedSnapshot(platform, seedTime)]);
  }
  const runByIdempotency = new Map<string, LearningLoopRunResult>();
  const rollbackByIdempotency = new Map<string, SubdomainWeightSnapshot>();
  const quarantinedAudit: QuarantinedEngagementSample[] = [];
  const events: SubdomainLearningOutboxEvent[] = [];

  const repo: SubdomainLearningRepositoryPort = {
    async getLatestVersion(platform) {
      const list = historyByPlatform.get(platform);
      if (!list || list.length === 0) return null;
      return structuredClone(list[list.length - 1]);
    },
    async getVersion(platform, version) {
      const list = historyByPlatform.get(platform) ?? [];
      const found = list.find((item) => item.version === version);
      return found ? structuredClone(found) : null;
    },
    async listVersions(platform) {
      const list = historyByPlatform.get(platform) ?? [];
      return list.map((item) => structuredClone(item));
    },
    async saveVersion(snapshot) {
      const list = historyByPlatform.get(snapshot.platform) ?? [];
      if (list.length >= SUBDOMAIN_LEARNING_LIMITS.maxHistoryPerPlatform) {
        list.shift();
      }
      list.push(structuredClone(snapshot));
      historyByPlatform.set(snapshot.platform, list);
    },
    async findRunByIdempotencyKey(idempotencyKey) {
      const existing = runByIdempotency.get(idempotencyKey);
      return existing ? structuredClone(existing) : null;
    },
    async saveRunResult(result) {
      runByIdempotency.set(result.idempotencyKey, structuredClone(result));
    },
    async findRollbackByIdempotencyKey(idempotencyKey) {
      const existing = rollbackByIdempotency.get(idempotencyKey);
      return existing ? structuredClone(existing) : null;
    },
    async saveRollbackResult(idempotencyKey, snapshot) {
      rollbackByIdempotency.set(idempotencyKey, structuredClone(snapshot));
    },
    async saveQuarantinedSamples(records) {
      for (const rec of records) {
        if (quarantinedAudit.length >= SUBDOMAIN_LEARNING_LIMITS.maxQuarantinedAuditRecords) {
          quarantinedAudit.shift();
        }
        quarantinedAudit.push(structuredClone(rec));
      }
    },
    async listQuarantinedSamples(platform) {
      return quarantinedAudit
        .filter((rec) => rec.platform === platform)
        .map((rec) => structuredClone(rec));
    },
  };

  const outbox: SubdomainLearningOutboxPort = {
    async append(event) {
      if (events.length >= SUBDOMAIN_LEARNING_LIMITS.maxOutboxEvents) {
        events.shift();
      }
      events.push(structuredClone(event));
    },
  };

  return {
    repo,
    outbox,
    outboxEvents: () => events.map((ev) => structuredClone(ev)),
  };
}
