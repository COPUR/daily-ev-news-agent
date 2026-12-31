import type { Candidate, Cluster } from "./domain.js";
import type { DedupRawArticle } from "./types.js";

export interface DedupArticleGateway {
  listRawArticlesSince(cutoff: Date): Promise<DedupRawArticle[]>;
  persistClusters(args: {
    runId: string;
    cutoff: Date;
    candidates: Candidate[];
    clusters: Cluster[];
  }): Promise<{
    duplicatesCount: number;
  }>;
}

export interface DedupClusterView {
  clusterId: string;
  primaryArticleId: string;
  articleIds: string[];
}

export interface DedupClusterQueryPort {
  findClusterById(clusterId: string): Promise<Record<string, any> | null>;
}
