import { describe, expect, it, vi } from "vitest";
import { NEWS_SOURCE_CATALOG, validateNewsSourceCatalog } from "../src/services/newsSources/catalog.js";
import { syncNewsSourceCatalog } from "../src/services/newsSources/sync.js";

describe("news source catalog", () => {
  it("contains the historical RSS and scrape sources with unique HTTPS endpoints", () => {
    expect(() => validateNewsSourceCatalog()).not.toThrow();
    expect(NEWS_SOURCE_CATALOG).toHaveLength(31);
    expect(NEWS_SOURCE_CATALOG.filter((source) => source.sourceType === "rss")).toHaveLength(15);
    expect(NEWS_SOURCE_CATALOG.filter((source) => source.sourceType === "scrape")).toHaveLength(16);
    expect(NEWS_SOURCE_CATALOG.filter((source) => source.enabled)).toHaveLength(28);
    expect(NEWS_SOURCE_CATALOG.map((source) => source.name)).toEqual(expect.arrayContaining([
      "Electrek RSS",
      "InsideEVs RSS",
      "Autohome China News (Scrape)",
      "NVIDIA Newsroom",
      "OpenAI Research",
      "Wayve News",
    ]));
  });

  it("rejects duplicate names and non-HTTPS catalog URLs", () => {
    const base = NEWS_SOURCE_CATALOG[0];
    expect(() => validateNewsSourceCatalog([base, base])).toThrow(/duplicate/i);
    expect(() => validateNewsSourceCatalog([{ ...base, name: "Unsafe", config: { url: "http://127.0.0.1/rss" } }]))
      .toThrow(/https/i);
  });

  it("syncs idempotently while delegating enabled preservation to the repository", async () => {
    const upsertCatalogSource = vi.fn()
      .mockResolvedValueOnce("created")
      .mockResolvedValueOnce("updated");
    const disableDummySources = vi.fn(async () => 3);
    const result = await syncNewsSourceCatalog({
      catalog: NEWS_SOURCE_CATALOG.slice(0, 2),
      repository: { upsertCatalogSource, disableDummySources },
      preserveEnabled: true,
      disableDummySources: true,
    });
    expect(result).toEqual({ total: 2, created: 1, updated: 1, disabledDummySources: 3 });
    expect(upsertCatalogSource).toHaveBeenCalledWith(NEWS_SOURCE_CATALOG[0], { preserveEnabled: true });
  });
});
