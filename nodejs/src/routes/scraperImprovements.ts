import { Router } from "express";
import { env } from "../config/env.js";
import type { ScraperImprovementApplication } from "../services/scraperImprovement/index.js";
import { ScraperImprovementPolicyError } from "../services/scraperImprovement/governance.js";
import {
  buildScraperImprovementWorkflow,
  summarizeScraperImprovementWorkflows,
} from "../services/scraperImprovement/workflow.js";

function sendMutationError(reply: any, error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  const duplicate = Number((error as { code?: number })?.code) === 11000;
  const policyRejected = error instanceof ScraperImprovementPolicyError;
  const status = policyRejected
    ? 422
    : duplicate || /concurrently|cannot transition/i.test(message)
    ? 409
    : /not found/i.test(message)
      ? 404
      : /required|at least|invalid/i.test(message)
        ? 400
        : 500;
  return reply.status(status).json({
    code: policyRejected
      ? "scraper_improvement_policy_rejected"
      : duplicate ? "proposal_already_exists" : "scraper_improvement_error",
    detail: status === 500 ? "Scraper improvement request failed" : message,
  });
}

export function createScraperImprovementsRouter(options: {
  application: ScraperImprovementApplication;
  mutationsEnabled?: boolean;
  implementationDispatcherAvailable?: boolean;
}) {
  const router = Router();
  const application = options.application;
  const mutationsEnabled = options.mutationsEnabled ?? env.SCRAPER_IMPROVEMENT_PROPOSALS_ENABLED;
  const implementationDispatcherAvailable = options.implementationDispatcherAvailable
    ?? (env.EVENT_OUTBOX_ENABLED && env.EVENT_OUTBOX_DISPATCHER_ENABLED);

  router.use("/scraper-improvements", (_request, reply, next) => {
    reply.setHeader("Cache-Control", "no-store");
    next();
  });

  router.get("/scraper-improvements/proposals/page", async (request, reply) => {
    const limit = Math.max(1, Math.min(Number(request.query.limit ?? 50), 200));
    const offset = Math.max(0, Number(request.query.offset ?? 0));
    const items = await application.list({ limit, offset });
    const workflows = items.map(buildScraperImprovementWorkflow);
    const itemsWithWorkflow = items.map((proposal, index) => ({ ...proposal, workflow: workflows[index] }));
    const workflowSummary = summarizeScraperImprovementWorkflows(workflows, {
      proposalGenerationEnabled: mutationsEnabled,
      implementationDispatcherAvailable,
    });
    return reply.json({ items: itemsWithWorkflow, workflowSummary, limit, offset, hasMore: items.length === limit });
  });

  router.post("/scraper-improvements/proposals/from-run", async (request, reply) => {
    if (!mutationsEnabled) {
      return reply.status(409).json({
        code: "scraper_improvement_disabled",
        detail: "Scraper improvement proposal generation is disabled",
      });
    }
    const body = (request.body ?? {}) as Record<string, unknown>;
    try {
      const proposal = await application.proposeFromRun({
        runId: String(body.runId || ""),
        sourceId: String(body.sourceId || ""),
        requestedReason: String(body.reason || ""),
        requestedBy: request.oauth?.subject || "local-operator",
      });
      return reply.status(201).json(proposal);
    } catch (error) {
      return sendMutationError(reply, error);
    }
  });

  router.patch("/scraper-improvements/proposals/:proposalId/decision", async (request, reply) => {
    if (!mutationsEnabled) {
      return reply.status(409).json({
        code: "scraper_improvement_disabled",
        detail: "Scraper improvement proposal decisions are disabled",
      });
    }
    const body = (request.body ?? {}) as Record<string, unknown>;
    const decision = String(body.decision || "");
    if (decision !== "approve" && decision !== "reject") {
      return reply.status(400).json({ code: "invalid_decision", detail: "decision must be approve or reject" });
    }
    try {
      const proposal = await application.decide({
        id: String(request.params.proposalId || ""),
        decision,
        reason: String(body.reason || ""),
        actorId: request.oauth?.subject || "local-operator",
      });
      return reply.json(proposal);
    } catch (error) {
      return sendMutationError(reply, error);
    }
  });

  return router;
}
