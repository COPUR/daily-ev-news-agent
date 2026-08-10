import crypto from "node:crypto";
import type { ScrapeIssueCode } from "../ingestion/types.js";
import {
  governScraperImprovementPlan,
  ScraperImprovementPolicyError,
  type ScraperImprovementGovernanceSnapshot,
} from "./governance.js";
import { buildScraperImprovementWorkflow } from "./workflow.js";

export type ScraperImprovementStatus = "proposed" | "approved_for_sandbox" | "rejected";
export type ScraperImprovementImplementationStatus =
  | "not_requested"
  | "queued"
  | "running"
  | "succeeded"
  | "failed";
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

export type ScraperImprovementPlanDraft = {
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

export type ScraperImprovementPlan = ScraperImprovementPlanDraft & {
  governance: ScraperImprovementGovernanceSnapshot;
};

export type ScraperImprovementImplementation = {
  status: ScraperImprovementImplementationStatus;
  requestId: string | null;
  requestedAt: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  lastError: string | null;
};

export type ScraperImprovementImplementationRequest = {
  requestId: string;
  requestedAt: string;
  requestedBy: string;
  proposalId: string;
  correlationId: string;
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
  implementation: ScraperImprovementImplementation;
};

export interface ScraperImprovementPlannerPort {
  plan(input: ScraperImprovementEvidence): Promise<ScraperImprovementPlanDraft>;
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
    implementationRequest: ScraperImprovementImplementationRequest | null;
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
  implementationRequestIdFactory?: () => string;
}) {
  const now = args.now ?? (() => new Date());
  const idFactory = args.idFactory ?? (() => crypto.randomUUID());
  const implementationRequestIdFactory = args.implementationRequestIdFactory ?? (() => crypto.randomUUID());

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
      const plan = governScraperImprovementPlan(await args.planner.plan(evidence));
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
        implementation: {
          status: "not_requested",
          requestId: null,
          requestedAt: null,
          startedAt: null,
          finishedAt: null,
          lastError: null,
        },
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
      if (input.decision === "approve" && !buildScraperImprovementWorkflow(current).canApproveForSandbox) {
        throw new ScraperImprovementPolicyError(["approval.governance_required"]);
      }
      const decidedAt = now().toISOString();
      const decidedBy = requiredText(input.actorId, "actorId", 180);
      const implementationRequest = input.decision === "approve" && current.changeType !== "no_change"
        ? {
          requestId: implementationRequestIdFactory(),
          requestedAt: decidedAt,
          requestedBy: decidedBy,
          proposalId: current.id,
          correlationId: `scraper-improvement:${current.id}`,
        }
        : null;
      const updated = await args.repository.decide({
        id: current.id,
        status: input.decision === "approve" ? "approved_for_sandbox" : "rejected",
        decidedAt,
        decidedBy,
        decisionReason: reason,
        implementationRequest,
      });
      if (!updated) throw new Error("proposal changed concurrently");
      return updated;
    },

    list(options?: { limit?: number; offset?: number }) {
      return args.repository.list(options);
    },
  };
}
