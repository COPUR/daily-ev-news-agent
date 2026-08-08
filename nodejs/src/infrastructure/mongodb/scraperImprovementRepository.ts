import mongoose from "mongoose";
import type {
  ScraperImprovementEvidence,
  ScraperImprovementProposal,
  ScraperImprovementRepositoryPort,
} from "../../services/scraperImprovement/application.js";
import {
  PipelineLogModel,
  PipelineRunModel,
  ScraperImprovementProposalModel,
  SourceModel,
} from "./models.js";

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
  }): Promise<ScraperImprovementProposal | null> {
    const row = await ScraperImprovementProposalModel.findOneAndUpdate(
      { _id: input.id, status: "proposed" },
      { $set: {
        status: input.status,
        decidedAt: new Date(input.decidedAt),
        decidedBy: input.decidedBy,
        decisionReason: input.decisionReason,
      } },
      { new: true },
    ).lean() as Record<string, any> | null;
    return row ? toProposal(row) : null;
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
