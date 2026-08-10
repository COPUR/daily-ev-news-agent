export const DASHBOARD_DEFAULT_TAB = "review";
export const SETUP_BLOCKING_BANNER_DURATION_MS = 30_000;

export function getBauSetupBlockers(readiness) {
  if (!readiness) return [];

  const blockers = [];
  if (!readiness.sourceReady) {
    blockers.push("Enable and validate at least one news source.");
  }
  if (!readiness.providerReady) {
    const provider = String(readiness.provider || "selected provider").trim();
    blockers.push(`Add the required draft-generation credential for ${provider}.`);
  }
  return blockers;
}
