import { describe, expect, it } from "vitest";
import { buildTurkishLocalLlmPrompt, parseTurkishLocalLlmOutput } from "../src/services/articleVariants.js";

describe("article variant local Turkish prompt", () => {
  it("builds the required Turkish EV briefing instruction format", () => {
    const prompt = buildTurkishLocalLlmPrompt({
      article: {
        title: "Tesla updates BMS strategy",
        summary: "A short summary",
        fullText: "Full article text",
        url: "https://example.com/news/tesla-bms",
        extractedFactsJson: "{\"range_km\":500}",
        entitiesJson: "{\"companies\":[\"Tesla\"]}",
      },
    });

    expect(prompt).toContain("Rewrite this article for a Turkish daily EV briefing in a playful and teaching in depth but professional tone.");
    expect(prompt).toContain("Output format:");
    expect(prompt).toContain("- A short Turkish headline");
    expect(prompt).toContain("- 4-7 bullet insights (each bullet must be grounded in the article context)");
    expect(prompt).toContain("- 'Neden önemli?' (why it matters) in 2-3 sentences");
    expect(prompt).toContain("- End with: Kaynak: <original URL>");
    expect(prompt).toContain("Constraints: No copying long phrases verbatim from the article. No invented numbers. Keep it concise.");
    expect(prompt).toContain("Original URL: https://example.com/news/tesla-bms");
  });

  it("parses local output and appends Kaynak when missing", () => {
    const parsed = parseTurkishLocalLlmOutput(
      "Kisa Baslik\n- Madde 1\n- Madde 2\nNeden önemli? Bu gelisme etkili.",
      "Fallback Baslik",
      "https://example.com/a1",
    );
    expect(parsed).toBeTruthy();
    expect(parsed?.title).toBe("Kisa Baslik");
    expect(parsed?.summary).toContain("Kaynak: https://example.com/a1");
  });

  it("replaces placeholder URL in Kaynak line", () => {
    const parsed = parseTurkishLocalLlmOutput(
      "Baslik\n- Madde\nNeden önemli? Etkili.\nKaynak: <original URL>",
      "Fallback",
      "https://example.com/a2",
    );
    expect(parsed).toBeTruthy();
    expect(parsed?.summary).toContain("Kaynak: https://example.com/a2");
    expect(parsed?.summary).not.toContain("<original URL>");
  });
});

