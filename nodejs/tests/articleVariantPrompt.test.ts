import { describe, expect, it } from "vitest";
import { buildTurkishLocalLlmPrompt, parseTurkishLocalLlmOutput } from "../src/services/articleVariants.js";

describe("article variant local Turkish prompt", () => {
  it("builds the strict steerF0cus Turkish EV briefing contract", () => {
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
    expect(prompt).toContain('strict JSON object with exactly these keys: "title", "summary"');
    expect(prompt).toContain("4-7 bullet insights");
    expect(prompt).toContain("at most 120 Unicode characters");
    expect(prompt).toContain("Neden önemli?");
    expect(prompt).toContain("Target 850-1050 Unicode characters");
    expect(prompt).toContain("No invented numbers");
    expect(prompt).toContain("1200 Unicode characters");
    expect(prompt).toContain("Original URL: https://example.com/news/tesla-bms");
  });

  it("rejects local output when the strict JSON/source contract is missing", () => {
    const parsed = parseTurkishLocalLlmOutput(
      "Kisa Baslik\n- Madde 1\n- Madde 2\nNeden önemli? Bu gelisme etkili.",
      "Fallback Baslik",
      "https://example.com/a1",
    );
    expect(parsed).toBeNull();
  });

  it("parses a strict structured local response", () => {
    const url = "https://example.com/a2";
    const summary = [
      "- Tesla yeni BMS stratejisini acikladi.",
      "- Yazilim katmani termal kontrolu etkiliyor.",
      "- Surucu deneyimi entegrasyona bagli.",
      "- Teknik ayrinti operasyon maliyetine yansiyor.",
      "Neden önemli? Bu bir donanim haberi degil. Asil mesele, sistemin uctan uca calismasi.",
      `Kaynak: ${url}`,
    ].join("\n");
    const parsed = parseTurkishLocalLlmOutput(
      JSON.stringify({ title: "BMS stratejisi degisiyor", summary }),
      "Fallback",
      url,
    );
    expect(parsed).toBeTruthy();
    expect(parsed?.title).toBe("BMS stratejisi degisiyor");
    expect(parsed?.summary).toBe(summary);
  });
});
