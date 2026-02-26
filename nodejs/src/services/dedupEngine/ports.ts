import type { Candidate, Cluster } from "./domain.js";
import type { DedupRawArticle } from "./types.js";

export interface DedupArticleGateway {
  listRawArticlesSince(cutoff: Date): Promise<DedupRawArticle[]>;
  persistClusters(args: {
    cutoff: Date;
    candidates: Candidate[];
    clusters: Cluster[];
  }): Promise<{
    duplicatesCount: number;
  }>;
}
