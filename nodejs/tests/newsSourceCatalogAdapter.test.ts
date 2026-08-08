import { beforeEach, describe, expect, it, vi } from "vitest";
import { NEWS_SOURCE_CATALOG } from "../src/services/newsSources/catalog.js";

const existsMock = vi.fn();
const updateOneMock = vi.fn();
const updateManyMock = vi.fn();

vi.mock("../src/infrastructure/mongodb/models.js", () => ({
  SourceModel: {
    exists: existsMock,
    updateOne: updateOneMock,
    updateMany: updateManyMock,
  },
}));

describe("Mongo news source catalog adapter", () => {
  beforeEach(() => {
    existsMock.mockReset();
    updateOneMock.mockReset().mockResolvedValue({ acknowledged: true });
    updateManyMock.mockReset().mockResolvedValue({ modifiedCount: 2 });
  });

  it("does not overwrite enabled for an existing source", async () => {
    existsMock.mockResolvedValue({ _id: "existing" });
    const { mongoNewsSourceCatalogRepository } = await import("../src/infrastructure/mongodb/newsSourceCatalogAdapter.js");
    await mongoNewsSourceCatalogRepository.upsertCatalogSource(NEWS_SOURCE_CATALOG[0], { preserveEnabled: true });
    const update = updateOneMock.mock.calls[0][1];
    expect(update.$set.enabled).toBeUndefined();
    expect(update.$setOnInsert).toEqual({ name: "Electrek RSS" });
  });

  it("sets the catalog enabled default for a new source", async () => {
    existsMock.mockResolvedValue(null);
    const { mongoNewsSourceCatalogRepository } = await import("../src/infrastructure/mongodb/newsSourceCatalogAdapter.js");
    await mongoNewsSourceCatalogRepository.upsertCatalogSource(NEWS_SOURCE_CATALOG[0], { preserveEnabled: true });
    expect(updateOneMock.mock.calls[0][1].$set.enabled).toBe(true);
  });

  it("disables only explicitly identified dummy sources", async () => {
    const { mongoNewsSourceCatalogRepository } = await import("../src/infrastructure/mongodb/newsSourceCatalogAdapter.js");
    await expect(mongoNewsSourceCatalogRepository.disableDummySources()).resolves.toBe(2);
    expect(updateManyMock).toHaveBeenCalledWith(
      { enabled: true, $or: [{ name: /^DUMMY\s/i }, { tags: "dummy" }] },
      { $set: { enabled: false } },
    );
  });
});
