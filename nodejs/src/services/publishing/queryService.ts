import type { DailyPostQueryItem, DailyPostQueryView, PlatformOverviewStats, PublishingQueryPort } from "./ports.js";

function toDailyPostView(post: Record<string, any> | null): DailyPostQueryView | null {
  if (!post) return null;
  const items = Array.isArray(post.items)
    ? ([...post.items] as DailyPostQueryItem[]).sort((left, right) => Number(left.position) - Number(right.position))
    : [];
  return {
    ...post,
    id: String(post._id ?? post.id ?? ""),
    _id: undefined,
    items,
  };
}

export class PublishingQueryService {
  constructor(private readonly queryPort: PublishingQueryPort) {}

  async getLatestDailyPost(): Promise<DailyPostQueryView | null> {
    const post = await this.queryPort.findLatestDailyPost();
    return toDailyPostView(post);
  }

  async getDailyPostByDate(postDate: string): Promise<DailyPostQueryView | null> {
    const normalized = String(postDate || "").trim();
    if (!normalized) return null;
    const post = await this.queryPort.findDailyPostByDate(normalized);
    return toDailyPostView(post);
  }

  async getOverviewStats(): Promise<PlatformOverviewStats> {
    return this.queryPort.countPlatformOverview();
  }
}
