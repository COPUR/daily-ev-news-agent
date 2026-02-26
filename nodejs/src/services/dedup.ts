import {
  DEFAULT_DEDUP_THRESHOLDS,
  buildCandidatesFromRawArticles,
  clusterCandidates,
  type Candidate,
  type Cluster,
  type DedupThresholds,
} from "./dedupEngine/domain.js";

export type { Candidate, Cluster, DedupThresholds };
export { DEFAULT_DEDUP_THRESHOLDS, clusterCandidates, buildCandidatesFromRawArticles };

export async function deduplicateRecent(days = 3): Promise<number> {
  const { dedupEngineService } = await import("./dedupEngine/index.js");
  const summary = await dedupEngineService.runRecent(days, {
    trigger: "pipeline",
  });
  return summary.duplicatesCount;
}
