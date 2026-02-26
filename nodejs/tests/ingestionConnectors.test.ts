import { describe, expect, it, vi } from "vitest";

const { fetchRssMock, fetchScrapeMock, fetchXMock, fetchGrokMock } = vi.hoisted(() => ({
  fetchRssMock: vi.fn(async () => ({ records: [], warnings: [], errors: [] })),
  fetchScrapeMock: vi.fn(async () => ({ records: [], warnings: [], errors: [] })),
  fetchXMock: vi.fn(async () => ({ records: [], warnings: [], errors: [] })),
  fetchGrokMock: vi.fn(async () => ({ records: [], warnings: [], errors: [] })),
}));

vi.mock("../src/services/connectors/rss.js", () => ({
  fetchRss: fetchRssMock,
}));

vi.mock("../src/services/connectors/scrape.js", () => ({
  fetchScrape: fetchScrapeMock,
}));

vi.mock("../src/services/connectors/x.js", () => ({
  fetchX: fetchXMock,
}));

vi.mock("../src/services/connectors/grok.js", () => ({
  fetchGrok: fetchGrokMock,
}));

describe("createDefaultIngestionConnectorRegistry", () => {
  it("registers rss/scrape/x/grok connectors with delegated handlers", async () => {
    const { createDefaultIngestionConnectorRegistry } = await import("../src/services/ingestion/connectors.js");
    const registry = createDefaultIngestionConnectorRegistry();

    await registry.rss?.({ url: "https://example.com/feed.xml" }, "rss-source");
    await registry.scrape?.({ listUrls: ["https://example.com/news"] }, "scrape-source");
    await registry.x?.({ handle: "evnews" }, "x-source");
    await registry.grok?.({ query: "physical ai" }, "grok-source");

    expect(fetchRssMock).toHaveBeenCalledTimes(1);
    expect(fetchScrapeMock).toHaveBeenCalledTimes(1);
    expect(fetchXMock).toHaveBeenCalledTimes(1);
    expect(fetchGrokMock).toHaveBeenCalledTimes(1);
  });
});
