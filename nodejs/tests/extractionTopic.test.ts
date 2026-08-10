import { describe, expect, it } from "vitest";

import { Topic } from "../src/domain/persistence.js";
import { classifyTopic } from "../src/services/extraction.js";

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
});
