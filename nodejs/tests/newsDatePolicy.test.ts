import { describe, expect, it } from "vitest";
import {
  coercePublishedAt,
  ingestionWindowBoundsUtc,
  ingestionWindowUtc,
  isoDateUtc,
  isPaginationLikeTitle,
  isPaginationLikeUrl,
  isWithinIngestionWindow,
} from "../src/services/newsDatePolicy.js";

describe("newsDatePolicy", () => {
  it("formats UTC date strings", () => {
    const value = new Date("2026-02-18T23:59:59.000Z");
    expect(isoDateUtc(value)).toBe("2026-02-18");
  });

  it("builds UTC date-only ingestion bounds and window metadata", () => {
    const now = new Date("2026-02-18T21:22:33.456Z");
    const bounds = ingestionWindowBoundsUtc(now, 3);

    expect(bounds.startInclusive.toISOString()).toBe("2026-02-15T00:00:00.000Z");
    expect(bounds.endExclusive.toISOString()).toBe("2026-02-19T00:00:00.000Z");
    expect(bounds.startDate).toBe("2026-02-15");
    expect(bounds.endDate).toBe("2026-02-18");
  });

  it("floors non-integer lookback days and clamps negative values", () => {
    const now = new Date("2026-02-18T08:00:00.000Z");
    const floored = ingestionWindowBoundsUtc(now, 3.9);
    const clamped = ingestionWindowBoundsUtc(now, -7);

    expect(floored.startDate).toBe("2026-02-15");
    expect(clamped.startDate).toBe("2026-02-18");
  });

  it("returns a date-only window helper payload", () => {
    const now = new Date("2026-02-18T12:00:00.000Z");
    expect(ingestionWindowUtc(now, 3)).toEqual({ startDate: "2026-02-15", endDate: "2026-02-18" });
  });

  it("accepts only publishedAt values within the inclusive date window", () => {
    const window = { startDate: "2026-02-15", endDate: "2026-02-18" };

    expect(isWithinIngestionWindow(new Date("2026-02-15T00:00:00.000Z"), window)).toBe(true);
    expect(isWithinIngestionWindow(new Date("2026-02-18T23:59:59.000Z"), window)).toBe(true);
    expect(isWithinIngestionWindow(new Date("2026-02-14T23:59:59.000Z"), window)).toBe(false);
    expect(isWithinIngestionWindow(new Date("2026-02-19T00:00:00.000Z"), window)).toBe(false);
  });

  it("detects pagination-like list URLs", () => {
    expect(isPaginationLikeUrl("https://example.com/news/page/2")).toBe(true);
    expect(isPaginationLikeUrl("https://example.com/news/PAGE/2/")).toBe(true);
    expect(isPaginationLikeUrl("https://example.com/news?page=3")).toBe(true);
    expect(isPaginationLikeUrl("https://example.com/news?page=03")).toBe(true);
  });

  it("does not mark non-pagination or invalid URLs as pagination-like", () => {
    expect(isPaginationLikeUrl("https://example.com/news?page=latest")).toBe(false);
    expect(isPaginationLikeUrl("https://example.com/news#page=2")).toBe(false);
    expect(isPaginationLikeUrl("not a valid url")).toBe(false);
    expect(isPaginationLikeUrl("")).toBe(false);
  });

  it("detects pagination-like titles", () => {
    expect(isPaginationLikeTitle("The Batch (Page 2)")).toBe(true);
    expect(isPaginationLikeTitle("PAGE 12 - Archive")).toBe(true);
  });

  it("does not mark normal titles as pagination-like", () => {
    expect(isPaginationLikeTitle("The Batch weekly roundup")).toBe(false);
    expect(isPaginationLikeTitle("")).toBe(false);
    expect(isPaginationLikeTitle(null)).toBe(false);
  });

  it("coerces only valid Date instances", () => {
    const valid = new Date("2026-02-18T00:00:00.000Z");
    const invalid = new Date("invalid");

    expect(coercePublishedAt(valid)).toBe(valid);
    expect(coercePublishedAt(invalid)).toBeNull();
    expect(coercePublishedAt(null)).toBeNull();
    expect(coercePublishedAt(undefined)).toBeNull();
  });
});
