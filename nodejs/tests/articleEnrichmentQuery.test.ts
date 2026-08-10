import { describe, expect, it } from "vitest";
import { pendingArticleEnrichmentFilter } from "../src/infrastructure/mongodb/articleEnrichmentQuery.js";

describe("article enrichment query", () => {
  it("selects records missing either full text or extracted facts without dropping scope", () => {
    expect(pendingArticleEnrichmentFilter({ ingestionRunId: "run-1", status: { $ne: "ignored" } })).toEqual({
      ingestionRunId: "run-1",
      status: { $ne: "ignored" },
      $or: [
        { fullText: null },
        { extractedFacts: null },
      ],
    });
  });
});
