import { describe, expect, it, vi } from "vitest";
import { NEWS_SOURCE_CATALOG, validateNewsSourceCatalog } from "../src/services/newsSources/catalog.js";
import { syncNewsSourceCatalog } from "../src/services/newsSources/sync.js";

describe("news source catalog", () => {
  it("contains the historical RSS and scrape sources with unique HTTPS endpoints", () => {
    expect(() => validateNewsSourceCatalog()).not.toThrow();
    expect(NEWS_SOURCE_CATALOG).toHaveLength(32);
    expect(NEWS_SOURCE_CATALOG.filter((source) => source.sourceType === "rss")).toHaveLength(15);
    expect(NEWS_SOURCE_CATALOG.filter((source) => source.sourceType === "scrape")).toHaveLength(17);
    expect(NEWS_SOURCE_CATALOG.filter((source) => source.enabled)).toHaveLength(29);
    expect(NEWS_SOURCE_CATALOG.map((source) => source.name)).toEqual(expect.arrayContaining([
      "Electrek RSS",
      "InsideEVs RSS",
      "Autohome China News (Scrape)",
      "NVIDIA Newsroom",
      "OpenAI Research",
      "Wayve News",
      "TRM Labs Blog",
    ]));
  });

  it("rejects duplicate names and non-HTTPS catalog URLs", () => {
    const base = NEWS_SOURCE_CATALOG[0];
    expect(() => validateNewsSourceCatalog([base, base])).toThrow(/duplicate/i);
    expect(() => validateNewsSourceCatalog([{ ...base, name: "Unsafe", config: { url: "http://127.0.0.1/rss" } }]))
      .toThrow(/https/i);
  });

  it("validates configured scrape fallback feeds with the same URL policy", () => {
    const base = NEWS_SOURCE_CATALOG.find((source) => source.sourceType === "scrape")!;
    expect(() => validateNewsSourceCatalog([{
      ...base,
      name: "Unsafe fallback",
      config: { ...base.config, rssFallbackUrls: ["http://127.0.0.1/feed.xml"] },
    }])).toThrow(/fallback.*https/i);
  });

  it("keeps the TRM Labs seed bounded to dated same-domain blog articles", () => {
    const source = NEWS_SOURCE_CATALOG.find((item) => item.name === "TRM Labs Blog");

    expect(source).toMatchObject({
      sourceType: "scrape",
      enabled: true,
      pollingMinutes: 360,
      tags: ["Blockchain Intelligence", "Crypto Compliance", "Security"],
      config: {
        listUrls: ["https://www.trmlabs.com/resources/blog"],
        sameDomainOnly: true,
        resolveArticleDates: true,
        requirePublishedAt: true,
      },
    });
    expect(source?.config.articleLinkSelectors).toEqual([
      "a[href^='/resources/blog/']",
      "a[href^='https://www.trmlabs.com/resources/blog/']",
    ]);
    expect(source?.config.allowPatterns).toEqual(["trmlabs.com/resources/blog/"]);
  });

  it("bounds the large Hugging Face history feed before ingestion", () => {
    const source = NEWS_SOURCE_CATALOG.find((item) => item.name === "Hugging Face Blog");
    expect(source?.config).toMatchObject({
      url: "https://huggingface.co/blog/feed.xml",
      itemLimit: 100,
    });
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
