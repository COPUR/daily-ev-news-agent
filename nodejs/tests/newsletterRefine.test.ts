import { describe, expect, it } from "vitest";
import {
  buildRefinePrompt,
  ensureCitationCoverageForRefine,
  parseRefineModelJson,
} from "../src/services/newsletterRefine.js";

describe("newsletter refine helpers", () => {
  it("parses JSON payload wrapped in markdown fences", () => {
    const payload = [
      "```json",
      "{\"headline\":\"Gunluk EV Bulteni\",\"content_markdown\":\"# Gunluk EV Bulteni\\n- [A1] Haber\",\"content_text\":\"Gunluk EV Bulteni\\n- [A1] Haber\"}",
      "```",
    ].join("\n");

    const parsed = parseRefineModelJson(payload);
    expect(parsed).not.toBeNull();
    expect(parsed?.headline).toBe("Gunluk EV Bulteni");
    expect(parsed?.content_markdown).toContain("[A1]");
  });

  it("appends missing citations to preserve deterministic traceability", () => {
    const covered = ensureCitationCoverageForRefine(
      "# Daily EV Briefing\n- [A1] Tesla update",
      "Daily EV Briefing\n- [A1] Tesla update",
      [
        { citation_id: "A1", article_id: 1, title: "Tesla update", url: "https://example.com/tesla" },
        { citation_id: "A2", article_id: 2, title: "BYD update", url: "https://example.com/byd" },
      ],
      "tr",
    );

    expect(covered.markdown).toContain("## Kaynak Eslestirme");
    expect(covered.markdown).toContain("[A2]");
    expect(covered.text).toContain("[A2]");
  });

  it("builds a Turkish refinement prompt with citation catalog", () => {
    const prompt = buildRefinePrompt({
      sourceLanguage: "en",
      targetLanguage: "tr",
      tone: "playful",
      contextLevel: "turkish,standard,automotive,ev",
      userInstruction: "Kisa ve net yaz",
      sourceHeadline: "Daily EV Briefing",
      sourceMarkdown: "# Daily EV Briefing\n- [A1] Item",
      sourceText: "Daily EV Briefing\n- [A1] Item",
      citationCatalog: [{ citation_id: "A1", article_id: 1, title: "Item", url: "https://example.com/item" }],
      sourceArticles: [{ citation_id: "A1", title: "Item", url: "https://example.com/item", summary: "summary" }],
    });

    expect(prompt).toContain("Turkish (Turkiye Turkcesi)");
    expect(prompt).toContain("[A1]");
    expect(prompt).toContain("Kisa ve net yaz");
  });
});

// Provider fallback behavior is tested separately to keep unit tests deterministic.
// (This test uses module mocks and dynamic imports.)
import { vi } from "vitest";

it("falls back to OpenAI when Hugging Face refine fails", async () => {
  vi.resetModules();

  // Configure env for this import session.
  process.env.LLM_PROVIDER = "huggingface";
  process.env.HUGGINGFACE_API_KEY = "dummy";
  process.env.OPENAI_API_KEY = "dummy";
  process.env.OPENAI_MODEL = "gpt-4o-mini";

  vi.mock("../src/services/huggingface.js", () => ({
    runHuggingFacePrompt: vi.fn(async () => {
      throw new Error("hf-down");
    }),
  }));

  vi.mock("openai", () => {
    class OpenAI {
      chat = {
        completions: {
          create: async () => ({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    headline: "Gunluk EV Bulteni",
                    content_markdown: [
                      "# Gunluk EV Bulteni",
                      "",
                      "## Bugunun Ozetleri",
                      "- [A1] Haber ([source](https://example.com/item))",
                      "",
                      "## Neden Onemli (EV/SDV/Batarya)",
                      "Kisa ve net bir ozet.",
                    ].join("\n"),
                    content_text: [
                      "Gunluk EV Bulteni",
                      "",
                      "Bugunun Ozetleri",
                      "- [A1] Haber (https://example.com/item)",
                      "",
                      "Neden Onemli (EV/SDV/Batarya)",
                      "Kisa ve net bir ozet.",
                    ].join("\n"),
                  }),
                },
              },
            ],
          }),
        },
      };
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      constructor(_args: any) {}
    }
    return { default: OpenAI };
  });

  const mod = await import("../src/services/newsletterRefine.js");
  const { refineNewsletterVariant } = mod;

  const out = await refineNewsletterVariant({
    sourceLanguage: "en",
    targetLanguage: "tr",
    tone: "neutral",
    contextLevel: "standard",
    userInstruction: "",
    sourceHeadline: "Daily EV Briefing",
    sourceMarkdown: "# Daily EV Briefing\n- [A1] Item",
    sourceText: "Daily EV Briefing\n- [A1] Item",
    citationCatalog: [{ citation_id: "A1", article_id: 1, title: "Item", url: "https://example.com/item" }],
    sourceArticles: [{ citation_id: "A1", title: "Item", url: "https://example.com/item", summary: "summary" }],
  });

  expect(out.provider).toBe("openai");
  expect(out.promptSnapshot.fallback_from).toBe("huggingface");
  expect(out.contentMarkdown).toContain("[A1]");
});
