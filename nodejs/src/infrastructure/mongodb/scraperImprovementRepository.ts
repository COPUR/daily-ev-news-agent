import mongoose from "mongoose";
import type {
  ScraperImprovementEvidence,
  ScraperImprovementImplementation,
  ScraperImprovementImplementationRequest,
  ScraperImprovementProposal,
  ScraperImprovementRepositoryPort,
} from "../../services/scraperImprovement/application.js";
import {
  PipelineLogModel,
  PipelineRunModel,
  EventOutboxModel,
  ScraperImprovementProposalModel,
  SourceModel,
} from "./models.js";
import { env } from "../../config/env.js";
import { createCanonicalEventEnvelope } from "../../services/eventing/envelope.js";
import { buildScraperImprovementImplementationRequestedEvent } from "../../services/scraperImprovement/events.js";
import { withMongoTransaction } from "./connection.js";
import {
  legacyUnverifiedGovernance,
  type ScraperImprovementGovernanceSnapshot,
} from "../../services/scraperImprovement/governance.js";

function toGovernance(value: unknown): ScraperImprovementGovernanceSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return legacyUnverifiedGovernance();
  const row = value as Record<string, any>;
  if (row.decision !== "allow" || !row.policyVersion) return legacyUnverifiedGovernance();
  return {
    policyVersion: String(row.policyVersion),
    decision: "allow",
    principlesApplied: Array.isArray(row.principlesApplied) ? row.principlesApplied.map(String) : [],
    skillsetsApplied: Array.isArray(row.skillsetsApplied) ? row.skillsetsApplied.map(String) : [],
    checks: Array.isArray(row.checks) ? row.checks.map((check: Record<string, any>) => ({
      id: String(check.id || "unknown"),
      passed: check.passed === true,
      detail: String(check.detail || ""),
    })) : [],
    humanApprovalRequired: row.humanApprovalRequired !== false,
    sandboxRequired: row.sandboxRequired !== false,
    toolAuthority: "none",
  };
}

function nullableIso(value: unknown): string | null {
  return value ? new Date(value as string | number | Date).toISOString() : null;
}

function toImplementation(value: unknown): ScraperImprovementImplementation {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {
      status: "not_requested",
      requestId: null,
      requestedAt: null,
      startedAt: null,
      finishedAt: null,
      lastError: null,
    };
  }
  const row = value as Record<string, any>;
  const validStatuses = new Set(["not_requested", "queued", "running", "succeeded", "failed"]);
  return {
    status: validStatuses.has(String(row.status)) ? row.status : "not_requested",
    requestId: row.requestId == null ? null : String(row.requestId),
    requestedAt: nullableIso(row.requestedAt),
    startedAt: nullableIso(row.startedAt),
    finishedAt: nullableIso(row.finishedAt),
    lastError: row.lastError == null ? null : String(row.lastError),
  };
}

function toProposal(row: Record<string, any>): ScraperImprovementProposal {
  return {
    id: String(row._id ?? row.id),
    runId: String(row.runId || ""),
    sourceId: String(row.sourceId || ""),
    sourceName: String(row.sourceName || ""),
    advisoryAction: String(row.advisoryAction || ""),
    diagnosis: String(row.diagnosis || ""),
    issueCodes: Array.isArray(row.issueCodes) ? row.issueCodes.map(String) : [],
    requestedReason: String(row.requestedReason || ""),
    requestedBy: String(row.requestedBy || ""),
    status: row.status,
    changeType: row.changeType,
    title: String(row.title || ""),
    rationale: String(row.rationale || ""),
    targetAreas: Array.isArray(row.targetAreas) ? row.targetAreas.map(String) : [],
    validationSteps: Array.isArray(row.validationSteps) ? row.validationSteps.map(String) : [],
    riskLevel: row.riskLevel,
    provider: String(row.provider || ""),
    model: String(row.model || ""),
    durationMs: Math.max(0, Number(row.durationMs || 0)),
    governance: toGovernance(row.governance),
    implementation: toImplementation(row.implementation),
    createdAt: new Date(row.createdAt).toISOString(),
    decidedAt: row.decidedAt ? new Date(row.decidedAt).toISOString() : null,
    decidedBy: row.decidedBy == null ? null : String(row.decidedBy),
    decisionReason: row.decisionReason == null ? null : String(row.decisionReason),
  } as ScraperImprovementProposal;
}

export class MongoScraperImprovementRepository implements ScraperImprovementRepositoryPort {
  async create(proposal: ScraperImprovementProposal): Promise<ScraperImprovementProposal> {
    const { id, ...record } = proposal;
    const created = await ScraperImprovementProposalModel.create({
      ...record,
      _id: id,
      createdAt: new Date(proposal.createdAt),
      decidedAt: proposal.decidedAt ? new Date(proposal.decidedAt) : null,
      implementation: {
        ...proposal.implementation,
        requestedAt: proposal.implementation.requestedAt ? new Date(proposal.implementation.requestedAt) : null,
        startedAt: proposal.implementation.startedAt ? new Date(proposal.implementation.startedAt) : null,
        finishedAt: proposal.implementation.finishedAt ? new Date(proposal.implementation.finishedAt) : null,
      },
    });
    return toProposal(created.toObject());
  }

  async findById(id: string): Promise<ScraperImprovementProposal | null> {
    const row = await ScraperImprovementProposalModel.findById(id).lean() as Record<string, any> | null;
    return row ? toProposal(row) : null;
  }

  async list(options?: { limit?: number; offset?: number }): Promise<ScraperImprovementProposal[]> {
    const limit = Math.max(1, Math.min(Number(options?.limit ?? 50), 200));
    const offset = Math.max(0, Number(options?.offset ?? 0));
    const rows = await ScraperImprovementProposalModel.find({}).sort({ createdAt: -1, _id: -1 })
      .skip(offset).limit(limit).lean() as Array<Record<string, any>>;
    return rows.map(toProposal);
  }

  async decide(input: {
    id: string;
    status: "approved_for_sandbox" | "rejected";
    decidedAt: string;
    decidedBy: string;
    decisionReason: string;
    implementationRequest: ScraperImprovementImplementationRequest | null;
  }): Promise<ScraperImprovementProposal | null> {
    return withMongoTransaction(async (session) => {
      const implementation = input.implementationRequest
        ? {
          status: "queued",
          requestId: input.implementationRequest.requestId,
          requestedAt: new Date(input.implementationRequest.requestedAt),
          startedAt: null,
          finishedAt: null,
          lastError: null,
        }
        : undefined;
      const row = await ScraperImprovementProposalModel.findOneAndUpdate(
        { _id: input.id, status: "proposed" },
        { $set: {
          status: input.status,
          decidedAt: new Date(input.decidedAt),
          decidedBy: input.decidedBy,
          decisionReason: input.decisionReason,
          ...(implementation ? { implementation } : {}),
        } },
        { new: true, session },
      ).lean() as Record<string, any> | null;
      if (!row) return null;

      if (input.implementationRequest) {
        const request = input.implementationRequest;
        const proposal = toProposal(row);
        const requestedEvent = buildScraperImprovementImplementationRequestedEvent(proposal, request);
        const envelope = createCanonicalEventEnvelope({
          eventId: requestedEvent.eventId,
          idempotencyKey: requestedEvent.idempotencyKey,
          topic: requestedEvent.topic,
          key: requestedEvent.key,
          aggregateId: requestedEvent.aggregateId,
          correlationId: requestedEvent.correlationId,
          schemaVersion: 1,
          aggregateVersion: null,
          offset: 1,
          occurredAt: requestedEvent.occurredAt,
          payload: requestedEvent.payload,
        });
        await EventOutboxModel.create([{
          eventId: envelope.eventId,
          idempotencyKey: envelope.idempotencyKey,
          topic: envelope.topic,
          key: envelope.key,
          aggregateId: envelope.aggregateId,
          correlationId: envelope.correlationId,
          schemaVersion: envelope.schemaVersion,
          aggregateVersion: envelope.aggregateVersion,
          version: envelope.version,
          offset: envelope.offset,
          occurredAt: new Date(envelope.occurredAt),
          publishedAt: new Date(envelope.publishedAt),
          payload: envelope.payload,
          source: "scraper-improvement",
          maxAttempts: env.EVENT_OUTBOX_MAX_ATTEMPTS,
          status: "pending",
          nextAttemptAt: new Date(envelope.occurredAt),
        }], { session });
      }

      return toProposal(row);
    });
  }
}

export class MongoScraperImprovementEvidenceReader {
  async findAdvisory(runId: string, sourceId: string): Promise<Omit<ScraperImprovementEvidence, "requestedReason"> | null> {
    if (!mongoose.isValidObjectId(sourceId)) return null;
    const [run, source, log] = await Promise.all([
      PipelineRunModel.exists({ _id: runId }),
      SourceModel.findById(sourceId).select({ name: 1 }).lean() as Promise<Record<string, any> | null>,
      PipelineLogModel.findOne({
        runId,
        sourceId,
        "payload.scrapeAdvisory.advisory": true,
      }).sort({ ts: -1 }).select({ payload: 1 }).lean() as Promise<Record<string, any> | null>,
    ]);
    const advisory = log?.payload?.scrapeAdvisory;
    if (!run || !source || !advisory || typeof advisory !== "object") return null;
    return {
      runId,
      sourceId,
      sourceName: String(source.name || "unknown"),
      advisoryAction: String(advisory.action || "manual_review"),
      diagnosis: String(advisory.diagnosis || "No model diagnosis was recorded."),
      issueCodes: Array.isArray(advisory.issueCodes) ? advisory.issueCodes.slice(0, 12) : [],
    };
  }
}
