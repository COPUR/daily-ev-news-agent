export function isoDateUtc(value: Date): string {
  return value.toISOString().slice(0, 10);
}

const DAY_MS = 24 * 60 * 60 * 1000;

export function ingestionWindowBoundsUtc(now: Date, daysBack: number): {
  startInclusive: Date;
  endExclusive: Date;
  startDate: string;
  endDate: string;
} {
  const midnightUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const startInclusive = new Date(midnightUtc.getTime() - Math.max(0, Math.floor(daysBack)) * DAY_MS);
  const endExclusive = new Date(midnightUtc.getTime() + DAY_MS);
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

function parseIsoDateToEpochUtc(dateOnly: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateOnly || "").trim());
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const epoch = Date.UTC(year, month - 1, day);

  const probe = new Date(epoch);
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) {
    return null;
  }
  return epoch;
}

export function ingestionWindowEpochBoundsUtc(window: { startDate: string; endDate: string }): {
  startInclusiveEpochMs: number;
  endExclusiveEpochMs: number;
} | null {
  const startInclusiveEpochMs = parseIsoDateToEpochUtc(window.startDate);
  const endEpochMs = parseIsoDateToEpochUtc(window.endDate);
  if (startInclusiveEpochMs == null || endEpochMs == null) return null;

  const endExclusiveEpochMs = endEpochMs + DAY_MS;
  if (endExclusiveEpochMs <= startInclusiveEpochMs) return null;
  return { startInclusiveEpochMs, endExclusiveEpochMs };
}

export function isWithinIngestionWindow(publishedAt: Date, window: { startDate: string; endDate: string }): boolean {
  const publishedAtEpochMs = publishedAt.getTime();
  if (!Number.isFinite(publishedAtEpochMs)) return false;

  const bounds = ingestionWindowEpochBoundsUtc(window);
  if (!bounds) return false;
  return publishedAtEpochMs >= bounds.startInclusiveEpochMs && publishedAtEpochMs < bounds.endExclusiveEpochMs;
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
