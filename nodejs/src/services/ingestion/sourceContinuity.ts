import type { ScrapeIssueCode, SourceContinuityPolicy } from "./types.js";

const CONTINUITY_ISSUES = new Set<ScrapeIssueCode>([
  "ACCESS_BLOCKED",
  "BOT_CHALLENGE",
  "ROBOTS_DENIED",
]);

export const SOURCE_CONTINUITY_POLICY: SourceContinuityPolicy = Object.freeze({
  preserveSource: true,
  accessCircumventionAllowed: false,
  approvedAlternativesOnly: true,
  allowedChannels: Object.freeze([
    "official_rss",
    "official_api",
    "official_newsletter",
    "approved_syndication",
  ] as const),
});

export function requiresSourceContinuity(issueCodes: readonly ScrapeIssueCode[]): boolean {
  return issueCodes.some((code) => CONTINUITY_ISSUES.has(code));
}

export function sourceContinuityProjection(issueCodes: readonly ScrapeIssueCode[]) {
  return {
    required: requiresSourceContinuity(issueCodes),
    ...SOURCE_CONTINUITY_POLICY,
    allowedChannels: SOURCE_CONTINUITY_POLICY.allowedChannels,
  };
}
