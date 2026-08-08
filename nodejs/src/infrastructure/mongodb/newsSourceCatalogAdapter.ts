import { SourceModel } from "./models.js";
import type { NewsSourceDefinition } from "../../services/newsSources/catalog.js";
import type { NewsSourceCatalogRepository } from "../../services/newsSources/sync.js";

export const mongoNewsSourceCatalogRepository: NewsSourceCatalogRepository = {
  async upsertCatalogSource(source: NewsSourceDefinition, options: { preserveEnabled: boolean }) {
    const existing = await SourceModel.exists({ name: source.name });
    const mutable = {
      sourceType: source.sourceType,
      priority: source.priority,
      pollingMinutes: source.pollingMinutes,
      tags: source.tags,
      config: source.config,
      auth: null,
    };
    const set = options.preserveEnabled && existing ? mutable : { ...mutable, enabled: source.enabled };
    await SourceModel.updateOne(
      { name: source.name },
      { $set: set, $setOnInsert: { name: source.name } },
      { upsert: true },
    );
    return existing ? "updated" : "created";
  },

  async disableDummySources() {
    const result = await SourceModel.updateMany(
      { enabled: true, $or: [{ name: /^DUMMY\s/i }, { tags: "dummy" }] },
      { $set: { enabled: false } },
    );
    return result.modifiedCount;
  },
};
