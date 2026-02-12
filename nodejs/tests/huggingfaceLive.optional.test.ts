import { describe, expect, it } from "vitest";
import { runHuggingFacePrompt } from "../src/services/huggingface.js";

const shouldRun = String(process.env.RUN_LIVE_HF_TEST || "").toLowerCase() === "true";

describe("Hugging Face live Turkish refine (optional)", () => {
  const testFn = shouldRun ? it : it.skip;

  testFn("produces strict JSON in Turkish via configured model", async () => {
    const apiKey = process.env.HUGGINGFACE_API_KEY;
    const modelId = process.env.HUGGINGFACE_MODEL_ID;
    expect(Boolean(apiKey)).toBe(true);
    expect(Boolean(modelId)).toBe(true);

    const prompt = [
      "Return ONLY strict JSON (no markdown fences) with keys: headline, content_markdown, content_text.",
      "Language: Turkish (Turkiye Turkcesi).",
      "Constraints:",
      "- Must include token [A1] exactly once in both content_markdown and content_text.",
      "- Keep it short, 1 bullet max.",
      "Input draft:",
      "headline=Daily EV Briefing",
      "content_markdown=# Daily EV Briefing\\n- [A1] Tesla battery update ([source](https://example.com/news/tesla-battery))",
      "content_text=Daily EV Briefing\\n- [A1] Tesla battery update (https://example.com/news/tesla-battery)",
    ].join("\n");

    const raw = await runHuggingFacePrompt({
      apiKey: apiKey!,
      modelId: modelId!,
      prompt,
      timeoutMs: 25_000,
      temperature: 0.2,
      maxTokens: 500,
    });

    const start = raw.indexOf("{");
    const end = raw.lastIndexOf("}");
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const parsed = JSON.parse(raw.slice(start, end + 1));

    expect(typeof parsed.headline).toBe("string");
    expect(typeof parsed.content_markdown).toBe("string");
    expect(typeof parsed.content_text).toBe("string");

    expect(parsed.content_markdown).toContain("[A1]");
    expect(parsed.content_text).toContain("[A1]");

    // Light sanity: Turkish characters/words may vary; this just checks it isn't the original English headline.
    expect(String(parsed.headline).toLowerCase()).not.toContain("daily ev briefing");
  }, 35_000);
});

