import { describe, expect, it, vi } from "vitest";

import { Topic } from "../src/domain/persistence.js";
import { classifyTopic, extractFacts, extractFullTextFromUrl } from "../src/services/extraction.js";
import * as retrievalTools from "../src/services/retrievalTools.js";

describe("topic classification", () => {
  it("prioritizes battery signals in title and summary over incidental software text", () => {
    expect(classifyTopic(
      "Global EV battery market share: CATL leads cell supply",
      "Battery makers expanded energy-storage capacity in the first half.",
      "The company also updated software used in its factory logistics platform.",
    )).toBe(Topic.BATTERY);

    expect(classifyTopic(
      "DOE backs a 489 MWh BESS project",
      "The grid-scale energy storage system uses lithium-ion battery packs.",
      "A vehicle software vendor was mentioned as a separate portfolio company.",
    )).toBe(Topic.BATTERY);
  });

  it("matches EV as a token rather than as a substring", () => {
    expect(classifyTopic("Developer conference recap", "New devices were announced.", null)).toBe(Topic.OTHER);
    expect(classifyTopic("EV charging network expands", null, null)).toBe(Topic.EV);
  });

  it("extracts structured facts (companies, numeric units, canonical domain) and delegates full-text retrieval", async () => {
    const facts = extractFacts(
      "CATL and BYD unveil 120 kWh LFP pack",
      "The new battery pack delivers 750 km of WLTP range across 50000 vehicles at $95.",
      "Additional telemetry confirms 18% efficiency gain.",
      "https://www.electrek.co/2026/08/catl-byd-pack",
    );
    expect(facts.who).toEqual(expect.arrayContaining(["BYD", "CATL"]));
    expect(facts.where).toBe("electrek.co");
    expect(facts.numbers).toEqual(
      expect.arrayContaining([
        { value: "120", unit: "kWh" },
        { value: "750", unit: "km" },
        { value: "50000", unit: "vehicles" },
      ]),
    );
    expect(facts.what.length).toBeGreaterThan(40);

    const shortFacts = extractFacts("Short title", null, undefined, "https://insideevs.com/news/1");
    expect(shortFacts.what).toBe("Short title");

    const spy = vi.spyOn(retrievalTools, "textRetrievalTool").mockResolvedValueOnce({
      response: "Retrieved article body text",
      language: "en",
      blocked: false,
      blockedReason: null,
      url: "https://insideevs.com/news/1",
      chars: 27,
      jsRendered: false,
    } as any);

    const extracted = await extractFullTextFromUrl("https://insideevs.com/news/1", {
      jsRender: false,
      minChars: 20,
    });
    expect(extracted).toEqual({
      text: "Retrieved article body text",
      language: "en",
      blocked: false,
      blockedReason: null,
      finalUrl: "https://insideevs.com/news/1",
    });
    spy.mockRestore();
  });
});
