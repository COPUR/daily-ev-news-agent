import type { DedupClusterQueryPort, DedupClusterView } from "./ports.js";

export class DedupClusterQueryService {
  constructor(private readonly queryPort: DedupClusterQueryPort) {}

  async getClusterById(clusterId: string): Promise<DedupClusterView | null> {
    const normalized = String(clusterId || "").trim();
    if (!normalized) return null;
    const cluster = await this.queryPort.findClusterById(normalized);
    if (!cluster) return null;
    return {
      clusterId: String(cluster._id ?? cluster.clusterId ?? ""),
      primaryArticleId: String(cluster.primaryArticleId ?? ""),
      articleIds: Array.isArray(cluster.memberArticleIds) ? cluster.memberArticleIds.map(String) : [],
    };
  }
}
