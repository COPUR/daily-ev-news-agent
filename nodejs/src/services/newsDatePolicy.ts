export function isoDateUtc(value: Date): string {
  return value.toISOString().slice(0, 10);
}

export function ingestionWindowBoundsUtc(now: Date, daysBack: number): {
  startInclusive: Date;
  endExclusive: Date;
  startDate: string;
  endDate: string;
} {
  const midnightUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const startInclusive = new Date(midnightUtc.getTime() - Math.max(0, Math.floor(daysBack)) * 24 * 60 * 60 * 1000);
  const endExclusive = new Date(midnightUtc.getTime() + 24 * 60 * 60 * 1000);
  return {
    startInclusive,
    endExclusive,
    startDate: isoDateUtc(startInclusive),
    endDate: isoDateUtc(midnightUtc),
  };
}

export function ingestionWindowUtc(now: Date, daysBack: number): { startDate: string; endDate: string } {
  const bounds = ingestionWindowBoundsUtc(now, daysBack);
  return { startDate: bounds.startDate, endDate: bounds.endDate };
}

export function isWithinIngestionWindow(publishedAt: Date, window: { startDate: string; endDate: string }): boolean {
  const date = isoDateUtc(publishedAt);
  return date >= window.startDate && date <= window.endDate;
}

export function isPaginationLikeUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(String(rawUrl || ""));
    const path = parsed.pathname.toLowerCase();
    if (/\/page\/\d+\/?$/.test(path)) return true;
    const page = parsed.searchParams.get("page");
    if (page && /^\d+$/.test(page)) return true;
    return false;
  } catch {
    return false;
  }
}

export function isPaginationLikeTitle(rawTitle: string | null): boolean {
  const value = String(rawTitle || "").trim().toLowerCase();
  if (!value) return false;
  return /\bpage\s+\d+\b/.test(value);
}

export function coercePublishedAt(value: Date | undefined | null): Date | null {
  return value instanceof Date && Number.isFinite(value.getTime()) ? value : null;
}
