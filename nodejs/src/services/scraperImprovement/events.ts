import type {
  ScraperImprovementImplementationRequest,
  ScraperImprovementProposal,
} from "./application.js";

export const SCRAPER_IMPROVEMENT_IMPLEMENTATION_REQUESTED_TOPIC =
  "scraper.improvement.implementation.requested.v1" as const;

export type ScraperImprovementImplementationRequestedPayload = {
  proposalId: string;
  implementationRequestId: string;
  changeType: ScraperImprovementProposal["changeType"];
  targetAreas: ScraperImprovementProposal["targetAreas"];
  approvedBy: string;
  approvedAt: string;
  policyVersion: string;
};

export function buildScraperImprovementImplementationRequestedEvent(
  proposal: ScraperImprovementProposal,
  request: ScraperImprovementImplementationRequest,
) {
  if (proposal.id !== request.proposalId) {
    throw new Error("implementation request proposal identity mismatch");
  }
  return {
    eventId: `scraper-implementation-${request.requestId}`,
    idempotencyKey: `scraper-improvement:${proposal.id}:implementation:v1`,
    topic: SCRAPER_IMPROVEMENT_IMPLEMENTATION_REQUESTED_TOPIC,
    key: proposal.id,
    aggregateId: proposal.id,
    correlationId: request.correlationId,
    occurredAt: request.requestedAt,
    payload: {
      proposalId: proposal.id,
      implementationRequestId: request.requestId,
      changeType: proposal.changeType,
      targetAreas: [...proposal.targetAreas],
      approvedBy: request.requestedBy,
      approvedAt: request.requestedAt,
      policyVersion: proposal.governance.policyVersion,
    } satisfies ScraperImprovementImplementationRequestedPayload,
  };
}
