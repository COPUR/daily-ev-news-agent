import crypto from "node:crypto";
import { logger } from "../../utils/logger.js";
import {
  buildCandidatesFromRawArticles,
  clusterCandidatesWithDecisionSupport,
  DEFAULT_DEDUP_DECISION_POLICY,
  DEFAULT_DEDUP_THRESHOLDS,
  type DedupAiJudge,
  type Candidate,
  type Cluster,
  type DedupDecisionPolicy,
  type DedupThresholds,
} from "./domain.js";
import { InMemoryDedupEventBus } from "./eventBus.js";
import type { DedupArticleGateway } from "./ports.js";
import { DedupEngineMongoRepository } from "./repository.js";
import type { DedupEngineRunSummary, DedupEventTopic } from "./types.js";

function normalizeDays(raw: number): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return 3;
  return Math.max(1, Math.min(Math.floor(parsed), 30));
}

function normalizeTrigger(raw: string): "pipeline" | "api" | "manual" {
  const value = String(raw || "").trim().toLowerCase();
  if (value === "pipeline") return "pipeline";
  if (value === "api") return "api";
  return "manual";
}

function createRunId(): string {
  return `dedup_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`;
}

export class DedupEngineService {
  private readonly bus: InMemoryDedupEventBus;
  private readonly aiJudge: DedupAiJudge | null;
  private readonly decisionPolicy: DedupDecisionPolicy;

  constructor(
    private readonly gateway: DedupArticleGateway,
    private readonly repository = new DedupEngineMongoRepository(),
    eventBus?: InMemoryDedupEventBus,
    aiJudge: DedupAiJudge | null = null,
    decisionPolicy: DedupDecisionPolicy = DEFAULT_DEDUP_DECISION_POLICY,
  ) {
    this.bus = eventBus || new InMemoryDedupEventBus();
    this.aiJudge = aiJudge;
    this.decisionPolicy = decisionPolicy;
  }

  onEvent<TPayload = Record<string, unknown>>(
    topic: DedupEventTopic,
    handler: (event: {
      id: string;
      eventId: string;
      topic: DedupEventTopic;
      key: string;
      aggregateId: string;
      correlationId: string;
      version: number;
      payload: TPayload;
      offset: number;
      occurredAt: string;
      publishedAt: string;
    }) => Promise<void> | void,
  ): () => void {
    return this.bus.subscribe(topic, handler as any);
  }

  getSchemaDescriptor() {
    return this.repository.getSchemaDescriptor();
  }

  async getStats() {
    return this.repository.getStats();
  }

  async getLatestRun() {
    return this.repository.getLatestRun();
  }

  async runRecent(
    daysRaw = 3,
    options?: {
      trigger?: "pipeline" | "api" | "manual";
      thresholds?: DedupThresholds;
      decisionPolicy?: DedupDecisionPolicy;
    },
  ): Promise<DedupEngineRunSummary> {
    const runId = createRunId();
    const startedAt = new Date().toISOString();
    const days = normalizeDays(daysRaw);
    const trigger = normalizeTrigger(options?.trigger || "manual");
    const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    const thresholdConfig = options?.thresholds || DEFAULT_DEDUP_THRESHOLDS;
    const decisionPolicy = options?.decisionPolicy || this.decisionPolicy;

    let candidates: Candidate[] = [];
    let clusters: Cluster[] = [];
    let duplicatesCount = 0;
    let errorMessage: string | null = null;

    try {
      await this.bus.publish("dedup.run.requested", runId, {
        runId,
        trigger,
        days,
        cutoffIso: cutoff.toISOString(),
      });

      const rawArticles = await this.gateway.listRawArticlesSince(cutoff);
      candidates = buildCandidatesFromRawArticles(rawArticles);
      await this.bus.publish("dedup.candidates.loaded", runId, {
        runId,
        candidateCount: candidates.length,
      });

      clusters = await clusterCandidatesWithDecisionSupport(candidates, {
        thresholds: thresholdConfig,
        policy: decisionPolicy,
        aiJudge: this.aiJudge,
      });
      await this.bus.publish("dedup.clustering.completed", runId, {
        runId,
        clusterCount: clusters.length,
      });

      const persisted = await this.gateway.persistClusters({
        runId,
        cutoff,
        candidates,
        clusters,
      });
      duplicatesCount = Number(persisted.duplicatesCount || 0);
      await this.bus.publish("dedup.persistence.completed", runId, {
        runId,
        duplicatesCount,
      });

      const finishedAt = new Date().toISOString();
      await this.bus.publish("dedup.run.completed", runId, {
        runId,
        status: "success",
        finishedAt,
      });

      const events = this.bus.listEventsByKey(runId).map((item) => ({
        id: item.id,
        eventId: item.eventId,
        idempotencyKey: item.idempotencyKey,
        topic: item.topic,
        aggregateId: item.aggregateId,
        correlationId: item.correlationId,
        schemaVersion: item.schemaVersion,
        aggregateVersion: item.aggregateVersion,
        version: item.version,
        payload: item.payload as Record<string, unknown>,
        occurredAt: item.occurredAt,
        publishedAt: item.publishedAt,
      }));

      const summary = await this.repository.persistRun({
        summary: {
          runId,
          status: "success",
          trigger,
          days,
          cutoffIso: cutoff.toISOString(),
          startedAt,
          finishedAt,
          candidateCount: candidates.length,
          clusterCount: clusters.length,
          duplicatesCount,
          error: null,
        },
        candidates,
        clusters,
        events,
      });

      logger.info(
        {
          runId,
          trigger,
          days,
          candidateCount: summary.candidateCount,
          clusterCount: summary.clusterCount,
          duplicatesCount: summary.duplicatesCount,
        },
        "dedup_engine_run_completed",
      );

      return summary;
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : String(error);
      const finishedAt = new Date().toISOString();
      await this.bus.publish("dedup.run.failed", runId, {
        runId,
        status: "failed",
        error: errorMessage,
        finishedAt,
      });
      const events = this.bus.listEventsByKey(runId).map((item) => ({
        id: item.id,
        eventId: item.eventId,
        idempotencyKey: item.idempotencyKey,
        topic: item.topic,
        aggregateId: item.aggregateId,
        correlationId: item.correlationId,
        schemaVersion: item.schemaVersion,
        aggregateVersion: item.aggregateVersion,
        version: item.version,
        payload: item.payload as Record<string, unknown>,
        occurredAt: item.occurredAt,
        publishedAt: item.publishedAt,
      }));
      const summary = await this.repository.persistRun({
        summary: {
          runId,
          status: "failed",
          trigger,
          days,
          cutoffIso: cutoff.toISOString(),
          startedAt,
          finishedAt,
          candidateCount: candidates.length,
          clusterCount: clusters.length,
          duplicatesCount,
          error: errorMessage,
        },
        candidates,
        clusters,
        events,
      });
      logger.error(
        {
          runId,
          trigger,
          days,
          error: errorMessage,
        },
        "dedup_engine_run_failed",
      );
      throw Object.assign(new Error(errorMessage), {
        dedupRun: summary,
      });
    }
  }
}
