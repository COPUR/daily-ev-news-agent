import crypto from "node:crypto";
import type { ScrapeIssueCode } from "../ingestion/types.js";

export type ScraperImprovementStatus = "proposed" | "approved_for_sandbox" | "rejected";
export type ScraperImprovementChangeType =
  | "source_config_patch"
  | "selector_fixture"
  | "connector_refactor"
  | "access_policy_review"
  | "no_change";
export type ScraperImprovementTargetArea =
  | "source_config"
  | "selector_fixture"
  | "scrape_connector"
  | "secure_http_client"
  | "robots_policy"
  | "connector_tests";

export type ScraperImprovementPlan = {
  changeType: ScraperImprovementChangeType;
  title: string;
  rationale: string;
  targetAreas: ScraperImprovementTargetArea[];
  validationSteps: string[];
  riskLevel: "low" | "medium" | "high";
  provider: string;
  model: string;
  durationMs: number;
};

export type ScraperImprovementEvidence = {
  runId: string;
  sourceId: string;
  sourceName: string;
  advisoryAction: string;
  diagnosis: string;
  issueCodes: ScrapeIssueCode[];
  requestedReason: string;
};

export type ScraperImprovementProposal = ScraperImprovementEvidence & ScraperImprovementPlan & {
  id: string;
  status: ScraperImprovementStatus;
  requestedBy: string;
  createdAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
  decisionReason: string | null;
};

export interface ScraperImprovementPlannerPort {
  plan(input: ScraperImprovementEvidence): Promise<ScraperImprovementPlan>;
}

export interface ScraperImprovementRepositoryPort {
  create(proposal: ScraperImprovementProposal): Promise<ScraperImprovementProposal>;
  findById(id: string): Promise<ScraperImprovementProposal | null>;
  list(options?: { limit?: number; offset?: number }): Promise<ScraperImprovementProposal[]>;
  decide(input: {
    id: string;
    status: "approved_for_sandbox" | "rejected";
    decidedAt: string;
    decidedBy: string;
    decisionReason: string;
  }): Promise<ScraperImprovementProposal | null>;
}

export interface ScraperImprovementEvidenceReaderPort {
  findAdvisory(runId: string, sourceId: string): Promise<Omit<ScraperImprovementEvidence, "requestedReason"> | null>;
}

function requiredText(value: unknown, name: string, maxLength: number): string {
  const text = String(value || "").replace(/\s+/g, " ").trim().slice(0, maxLength);
  if (!text) throw new Error(`${name} is required`);
  return text;
}

export function createScraperImprovementApplication(args: {
  repository: ScraperImprovementRepositoryPort;
  planner: ScraperImprovementPlannerPort;
  evidenceReader?: ScraperImprovementEvidenceReaderPort;
  now?: () => Date;
  idFactory?: () => string;
}) {
  const now = args.now ?? (() => new Date());
  const idFactory = args.idFactory ?? (() => crypto.randomUUID());

  return {
    async propose(input: ScraperImprovementEvidence & { requestedBy: string }) {
      const evidence: ScraperImprovementEvidence = {
        runId: requiredText(input.runId, "runId", 120),
        sourceId: requiredText(input.sourceId, "sourceId", 120),
        sourceName: requiredText(input.sourceName, "sourceName", 180),
        advisoryAction: requiredText(input.advisoryAction, "advisoryAction", 80),
        diagnosis: requiredText(input.diagnosis, "diagnosis", 600),
        issueCodes: Array.isArray(input.issueCodes) ? input.issueCodes.slice(0, 12) : [],
        requestedReason: requiredText(input.requestedReason, "requestedReason", 500),
      };
      const plan = await args.planner.plan(evidence);
      const proposal: ScraperImprovementProposal = {
        id: idFactory(),
        ...evidence,
        ...plan,
        status: "proposed",
        requestedBy: requiredText(input.requestedBy, "requestedBy", 180),
        createdAt: now().toISOString(),
        decidedAt: null,
        decidedBy: null,
        decisionReason: null,
      };
      return args.repository.create(proposal);
    },

    async proposeFromRun(input: {
      runId: string;
      sourceId: string;
      requestedReason: string;
      requestedBy: string;
    }) {
      if (!args.evidenceReader) throw new Error("scraper improvement evidence reader is unavailable");
      const runId = requiredText(input.runId, "runId", 120);
      const sourceId = requiredText(input.sourceId, "sourceId", 120);
      const evidence = await args.evidenceReader.findAdvisory(runId, sourceId);
      if (!evidence) throw new Error("scraper advisory evidence not found");
      return this.propose({
        ...evidence,
        requestedReason: input.requestedReason,
        requestedBy: input.requestedBy,
      });
    },

    async decide(input: { id: string; decision: "approve" | "reject"; reason: string; actorId: string }) {
      const reason = requiredText(input.reason, "decision reason", 500);
      if (reason.length < 12) throw new Error("decision reason must be at least 12 characters");
      const current = await args.repository.findById(requiredText(input.id, "proposal id", 120));
      if (!current) throw new Error("scraper improvement proposal not found");
      if (current.status !== "proposed") throw new Error(`proposal cannot transition from ${current.status}`);
      const updated = await args.repository.decide({
        id: current.id,
        status: input.decision === "approve" ? "approved_for_sandbox" : "rejected",
        decidedAt: now().toISOString(),
        decidedBy: requiredText(input.actorId, "actorId", 180),
        decisionReason: reason,
      });
      if (!updated) throw new Error("proposal changed concurrently");
      return updated;
    },

    list(options?: { limit?: number; offset?: number }) {
      return args.repository.list(options);
    },
  };
}
