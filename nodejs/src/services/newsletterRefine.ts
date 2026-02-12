import axios from "axios";
import OpenAI from "openai";
import { env } from "../config/env.js";
import type { CitationReference, JsonRecord } from "../types/domain.js";
import { runHuggingFacePrompt } from "./huggingface.js";

export interface RefineSourceArticle {
  citation_id: string;
  title: string;
  url: string;
  summary?: string;
}

export interface RefineNewsletterArgs {
  sourceLanguage: string;
  targetLanguage: string;
  tone: string;
  contextLevel: string;
  userInstruction?: string | null;
  sourceHeadline: string;
  sourceMarkdown: string;
  sourceText: string;
  citationCatalog: CitationReference[];
  sourceArticles?: RefineSourceArticle[];
}

export interface RefineNewsletterResult {
  headline: string;
  contentMarkdown: string;
  contentText: string;
  provider: string;
  promptSnapshot: JsonRecord;
}

export class NewsletterRefineError extends Error {}

function normalizeCitationId(raw?: string | null, index = 0): string {
  const candidate = String(raw || "").trim().toUpperCase();
  if (/^A\d+$/.test(candidate)) {
    return candidate;
  }
  return `A${index + 1}`;
}

function extractCitationIds(content: string): string[] {
  const matches = String(content || "").toUpperCase().match(/\[(A\d+)\]/g) ?? [];
  return [...new Set(matches.map((match) => match.replace(/[\[\]]/g, "")))];
}

export function ensureCitationCoverageForRefine(
  markdownInput: string,
  textInput: string,
  catalogInput: CitationReference[],
  language: string,
): { markdown: string; text: string } {
  const markdown = String(markdownInput || "").trim();
  const text = String(textInput || "").trim();
  const lang = String(language || "en").trim().toLowerCase();
  const catalog = (catalogInput || [])
    .map((item, index) => ({
      citation_id: normalizeCitationId(item.citation_id, index),
      article_id: Number(item.article_id || 0),
      url: String(item.url || ""),
      title: String(item.title || ""),
    }))
    .filter((item) => item.url);

  if (!catalog.length) {
    return { markdown, text };
  }

  const referenced = new Set([
    ...extractCitationIds(markdown),
    ...extractCitationIds(text),
  ]);
  const missing = catalog.filter((item) => !referenced.has(item.citation_id));
  if (!missing.length) {
    return { markdown, text };
  }

  const markdownHeading = lang === "tr" ? "## Kaynak Eslestirme" : "## Source Mapping";
  const textHeading = lang === "tr" ? "Kaynak Eslestirme" : "Source Mapping";
  const markdownLines = missing.map((item) => `- [${item.citation_id}] [${item.title}](${item.url})`);
  const textLines = missing.map((item) => `- [${item.citation_id}] ${item.title} (${item.url})`);

  return {
    markdown: `${markdown}\n\n${markdownHeading}\n${markdownLines.join("\n")}`,
    text: `${text}\n\n${textHeading}\n${textLines.join("\n")}`,
  };
}

function cleanJsonText(value: string): string {
  return value
    .replaceAll("```json", "")
    .replaceAll("```JSON", "")
    .replaceAll("```", "")
    .trim();
}

// Some instruction-tuned models (notably HF providers) may emit JSON-looking output that contains
// raw newline characters inside quoted strings, which makes it invalid JSON. This helper repairs
// the common case by escaping newlines only when inside string literals.
function repairJsonStringNewlines(input: string): string {
  const text = String(input || "").replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  let out = "";
  let inString = false;
  let escaped = false;

  for (let idx = 0; idx < text.length; idx += 1) {
    const ch = text[idx];
    if (!inString) {
      if (ch === "\"") {
        inString = true;
      }
      out += ch;
      continue;
    }

    if (escaped) {
      out += ch;
      escaped = false;
      continue;
    }

    if (ch === "\\") {
      out += ch;
      escaped = true;
      continue;
    }

    if (ch === "\"") {
      inString = false;
      out += ch;
      continue;
    }

    if (ch === "\n") {
      out += "\\n";
      continue;
    }

    out += ch;
  }

  return out;
}

function asStringRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function readRefinePayload(value: unknown): { headline: string; content_markdown: string; content_text: string } | null {
  const record = asStringRecord(value);
  if (!record) {
    return null;
  }

  const headline = record.headline;
  const contentMarkdown = record.content_markdown;
  const contentText = record.content_text;
  if (typeof headline !== "string" || typeof contentMarkdown !== "string" || typeof contentText !== "string") {
    return null;
  }

  const normalizedHeadline = headline.trim();
  if (!normalizedHeadline) {
    return null;
  }

  let normalizedMarkdown = contentMarkdown.trim();
  let normalizedText = contentText.trim();
  if (!normalizedMarkdown && !normalizedText) {
    return null;
  }
  // Some HF models occasionally return one representation empty. We repair the missing field to
  // keep the pipeline local-first and avoid unnecessary provider fallbacks.
  if (!normalizedMarkdown) normalizedMarkdown = normalizedText;
  if (!normalizedText) normalizedText = normalizedMarkdown;

  return {
    headline: normalizedHeadline,
    content_markdown: normalizedMarkdown,
    content_text: normalizedText,
  };
}

export function parseRefineModelJson(rawContent: string): { headline: string; content_markdown: string; content_text: string } | null {
  const cleaned = cleanJsonText(String(rawContent || ""));
  if (!cleaned) {
    return null;
  }

  const attempts: string[] = [cleaned];
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start >= 0 && end > start) {
    attempts.push(cleaned.slice(start, end + 1));
  }

  for (const candidate of attempts) {
    try {
      const direct = JSON.parse(candidate);
      const normalized = readRefinePayload(direct);
      if (normalized) return normalized;
    } catch {
      // continue
    }

    try {
      const repaired = repairJsonStringNewlines(candidate);
      const direct = JSON.parse(repaired);
      const normalized = readRefinePayload(direct);
      if (normalized) return normalized;
    } catch {
      // continue
    }
  }

  return null;
}

function sourceArticlesBlock(args: RefineNewsletterArgs): string {
  const entries = (args.sourceArticles || [])
    .map((item, index) => {
      const citationId = normalizeCitationId(item.citation_id, index);
      return [
        `citation=[${citationId}]`,
        `title=${item.title}`,
        `url=${item.url}`,
        `summary=${String(item.summary || "")}`,
      ].join("\n");
    })
    .join("\n\n");

  if (entries) {
    return entries;
  }

  return args.citationCatalog
    .map((item, index) => {
      const citationId = normalizeCitationId(item.citation_id, index);
      return [
        `citation=[${citationId}]`,
        `title=${item.title}`,
        `url=${item.url}`,
      ].join("\n");
    })
    .join("\n\n");
}

export function buildRefinePrompt(args: RefineNewsletterArgs): string {
  const targetLanguage = String(args.targetLanguage || "en").trim().toLowerCase();
  const languageLabel = targetLanguage === "tr" ? "Turkish (Turkiye Turkcesi)" : "English";
  const userInstruction = String(args.userInstruction || "").trim();
  const tone = String(args.tone || "neutral").trim().toLowerCase();
  const contextLevel = String(args.contextLevel || "standard").trim().toLowerCase();

  const citations = args.citationCatalog
    .map((item, index) => {
      const citationId = normalizeCitationId(item.citation_id, index);
      return `- [${citationId}] ${item.title} -> ${item.url}`;
    })
    .join("\n");

  const extraInstruction = userInstruction ? `User instruction:\n${userInstruction}` : "User instruction:\nNone";

  const structureMarkdown = targetLanguage === "tr"
    ? [
      "# <headline>",
      "",
      "## Bugunun Ozetleri",
      "- [A1] <tek cumlelik ozet> ([source](<url>))",
      "- [A2] <tek cumlelik ozet> ([source](<url>))",
      "",
      "## Neden Onemli (EV/SDV/Batarya)",
      "<2-4 cumle. Yalnizca verilen ozet/faktlerden yola cik. Emin degilsen 'haberlerde belirtildigi gibi' de.>",
    ].join("\n")
    : [
      "# <headline>",
      "",
      "## Top Stories",
      "- [A1] <single-sentence summary> ([source](<url>))",
      "- [A2] <single-sentence summary> ([source](<url>))",
      "",
      "## Why It Matters (EV/SDV/Battery)",
      "<2-4 sentences grounded in the provided summaries/facts. If uncertain, say 'reported' and cite.>",
    ].join("\n");

  const structureText = targetLanguage === "tr"
    ? [
      "<headline>",
      "",
      "Bugunun Ozetleri",
      "- [A1] <tek cumlelik ozet> (<url>)",
      "- [A2] <tek cumlelik ozet> (<url>)",
      "",
      "Neden Onemli (EV/SDV/Batarya)",
      "<2-4 cumle.>",
    ].join("\n")
    : [
      "<headline>",
      "",
      "Top Stories",
      "- [A1] <single-sentence summary> (<url>)",
      "- [A2] <single-sentence summary> (<url>)",
      "",
      "Why It Matters (EV/SDV/Battery)",
      "<2-4 sentences.>",
    ].join("\n");

  const languageSpecificNotes = targetLanguage === "tr"
    ? [
      "Language notes:",
      "- Use natural Turkiye Turkcesi (no English mixing unless it's a proper noun).",
      "- You may add unit conversions in parentheses (e.g., miles -> km) without adding new facts.",
      "- Keep it as a daily briefing; concise, readable, slightly playful when tone=playful.",
    ].join("\n")
    : [
      "Language notes:",
      "- Keep it as a daily briefing; concise and readable.",
    ].join("\n");

  return [
    "You are an EV newsroom editor.",
    `Task: Rewrite/translate the newsletter into ${languageLabel}.`,
    "Output ONLY strict JSON with keys: headline, content_markdown, content_text.",
    "Do not include markdown code fences.",
    "Do not output any text before or after the JSON object. The first non-whitespace character MUST be '{' and the last MUST be '}'.",
    "",
    "Hard rules:",
    "- Preserve citation tokens exactly: [A1], [A2], ...",
    "- Every story bullet MUST start with a citation token, like: - [A1] ...",
    "- The bullet for [A#] MUST use the matching URL from the citation catalog/source articles.",
    "- Do not add facts that are not present in the source draft or the source articles below.",
    "- Avoid copying long phrases verbatim; paraphrase.",
    "- If uncertain about a fact, label it as 'reported' and keep the citation.",
    "- You MUST cover every citation in the catalog exactly once in the bullet list (1 bullet per citation).",
    "- Do NOT invent new links. Do NOT use the word 'kaynak'/'source' as a citation token; ONLY [A#] tokens count as citations.",
    "- Keep content_markdown and content_text <= 1800 characters each.",
    "- content_markdown MUST follow the template headings exactly (do not omit sections).",
    "- content_text MUST follow the text template sections (do not omit sections).",
    "",
    `Tone: ${tone}`,
    `Context level: ${contextLevel}`,
    extraInstruction,
    languageSpecificNotes,
    "",
    "Expected markdown structure (template):",
    structureMarkdown,
    "",
    "Expected text structure (template):",
    structureText,
    "",
    "Citation catalog:",
    citations,
    "",
    "Source articles (ground truth summaries):",
    sourceArticlesBlock(args),
    "",
    "Source draft headline:",
    args.sourceHeadline || "",
    "",
    "Source draft markdown:",
    args.sourceMarkdown || "",
    "",
    "Source draft text:",
    args.sourceText || "",
  ].join("\n");
}

function getProviderPromptSnapshot(
  provider: string,
  prompt: string,
  args: RefineNewsletterArgs,
  options?: { fallbackFrom?: string },
): JsonRecord {
  return {
    provider,
    ...(options?.fallbackFrom ? { fallback_from: options.fallbackFrom } : {}),
    source_language: String(args.sourceLanguage || "").toLowerCase(),
    target_language: String(args.targetLanguage || "").toLowerCase(),
    tone: String(args.tone || "neutral"),
    context_level: String(args.contextLevel || "standard"),
    model:
      provider === "openai"
        ? env.OPENAI_MODEL
        : provider === "ollama"
          ? env.OLLAMA_MODEL
          : provider === "huggingface"
            ? env.HUGGINGFACE_MODEL_ID
            : provider === "xai"
              ? env.XAI_MODEL
              : "none",
    prompt,
  };
}

async function callHuggingFace(prompt: string): Promise<string> {
  if (!env.HUGGINGFACE_API_KEY) {
    throw new NewsletterRefineError("HUGGINGFACE_API_KEY is missing; set it in .env or Config & Secrets");
  }

  try {
    return await runHuggingFacePrompt({
      apiKey: env.HUGGINGFACE_API_KEY,
      modelId: env.HUGGINGFACE_MODEL_ID,
      endpointUrl: env.HUGGINGFACE_ENDPOINT_URL,
      prompt,
      timeoutMs: env.REQUEST_TIMEOUT_SECONDS * 1000,
      maxTokens: 1400,
      temperature: env.HUGGINGFACE_TEMPERATURE,
      topP: env.HUGGINGFACE_TOP_P,
      topK: env.HUGGINGFACE_TOP_K,
      minP: env.HUGGINGFACE_MIN_P,
    });
  } catch (error) {
    throw new NewsletterRefineError(`Hugging Face request failed: ${String(error instanceof Error ? error.message : error)}`);
  }
}

async function callOpenAICompatible(args: { provider: "openai" | "xai"; prompt: string }): Promise<string> {
  if (args.provider === "openai") {
    if (!env.OPENAI_API_KEY) {
      throw new NewsletterRefineError("OPENAI_API_KEY is missing; set it in .env or Config & Secrets");
    }
    const client = new OpenAI({ apiKey: env.OPENAI_API_KEY });
    const response = await client.chat.completions.create({
      model: env.OPENAI_MODEL,
      temperature: 0.2,
      messages: [{ role: "user", content: args.prompt }],
    });
    return String(response.choices[0]?.message?.content || "");
  }

  if (!env.XAI_API_KEY) {
    throw new NewsletterRefineError("XAI_API_KEY is missing; set it in .env or Config & Secrets");
  }
  const client = new OpenAI({ apiKey: env.XAI_API_KEY, baseURL: env.XAI_BASE_URL });
  const response = await client.chat.completions.create({
    model: env.XAI_MODEL,
    temperature: 0.2,
    messages: [{ role: "user", content: args.prompt }],
  });
  return String(response.choices[0]?.message?.content || "");
}

async function callOllama(prompt: string): Promise<string> {
  const response = await axios.post(
    `${env.OLLAMA_BASE_URL.replace(/\/$/, "")}/api/generate`,
    {
      model: env.OLLAMA_MODEL,
      prompt,
      stream: false,
      format: "json",
    },
    { timeout: env.REQUEST_TIMEOUT_SECONDS * 1000 },
  );

  return String(response.data?.response || "");
}

function validateRefineOutput(
  parsed: { headline: string; content_markdown: string; content_text: string },
  args: RefineNewsletterArgs,
): string[] {
  const issues: string[] = [];
  const lang = String(args.targetLanguage || "en").trim().toLowerCase();
  const md = String(parsed.content_markdown || "").trim();
  const text = String(parsed.content_text || "").trim();

  if (!parsed.headline?.trim()) issues.push("headline is empty");
  if (!md) issues.push("content_markdown is empty");
  if (!text) issues.push("content_text is empty");
  if (md.length > 2000) issues.push("content_markdown too long");
  if (text.length > 2000) issues.push("content_text too long");

  const catalog = (args.citationCatalog || [])
    .map((item, idx) => normalizeCitationId(item.citation_id, idx))
    .filter(Boolean);

  if (catalog.length) {
    const required = new Set(catalog);
    const mdRefs = new Set(extractCitationIds(md));
    const txtRefs = new Set(extractCitationIds(text));
    for (const id of required) {
      if (!mdRefs.has(id)) issues.push(`content_markdown missing citation ${id}`);
      if (!txtRefs.has(id)) issues.push(`content_text missing citation ${id}`);
    }

    const mdBullets = md.split("\n").filter((line) => line.trim().startsWith("- [A"));
    if (mdBullets.length < required.size) issues.push("content_markdown bullet list does not cover all citations");
  }

  if (lang === "tr") {
    if (!md.startsWith("#")) issues.push("content_markdown must start with '# <headline>'");
    if (!/##\s*bug/u.test(md.toLowerCase())) issues.push("content_markdown missing '## Bugunun Ozetleri' section");
    if (!/##\s*neden/u.test(md.toLowerCase())) issues.push("content_markdown missing '## Neden Onemli' section");
    if (!/neden/u.test(text.toLowerCase())) issues.push("content_text missing 'Neden Onemli' section");
  } else {
    if (!md.startsWith("#")) issues.push("content_markdown must start with '# <headline>'");
    if (!/##\s*top/u.test(md.toLowerCase())) issues.push("content_markdown missing '## Top Stories' section");
    if (!/##\s*why/u.test(md.toLowerCase())) issues.push("content_markdown missing '## Why It Matters' section");
    if (!/why/u.test(text.toLowerCase())) issues.push("content_text missing 'Why It Matters' section");
  }

  return issues;
}

function injectCitationsByUrl(lines: string[], catalog: Array<{ citation_id: string; url: string }>): string[] {
  const next = [...lines];
  for (const entry of catalog) {
    if (!entry.url) continue;
    const idx = next.findIndex((line) => line.includes(entry.url));
    if (idx < 0) continue;

    const line = next[idx];
    if (/\[A\d+\]/.test(line)) continue;

    const trimmed = line.trimStart();
    if (trimmed.startsWith("-")) {
      next[idx] = line.replace(/^(\s*-\s*)(.*)$/, (_m, prefix, rest) => `${prefix}[${entry.citation_id}] ${rest}`);
    } else {
      next[idx] = `[${entry.citation_id}] ${line}`;
    }
  }
  return next;
}

function normalizeRefineContent(
  parsed: { headline: string; content_markdown: string; content_text: string },
  args: RefineNewsletterArgs,
): { headline: string; content_markdown: string; content_text: string } {
  const headline = String(parsed.headline || "").trim();
  const lang = String(args.targetLanguage || "en").trim().toLowerCase();

  const mdHeadingStories = lang === "tr" ? "## Bugunun Ozetleri" : "## Top Stories";
  const mdHeadingWhy = lang === "tr" ? "## Neden Onemli (EV/SDV/Batarya)" : "## Why It Matters (EV/SDV/Battery)";
  const textHeadingStories = lang === "tr" ? "Bugunun Ozetleri" : "Top Stories";
  const textHeadingWhy = lang === "tr" ? "Neden Onemli (EV/SDV/Batarya)" : "Why It Matters (EV/SDV/Battery)";

  const catalog = (args.citationCatalog || [])
    .map((item, idx) => ({
      citation_id: normalizeCitationId(item.citation_id, idx),
      url: String(item.url || ""),
    }))
    .filter((item) => item.url);

  // Markdown normalization.
  let md = String(parsed.content_markdown || "").trim();
  let mdLines = md.split("\n");
  mdLines = injectCitationsByUrl(mdLines, catalog);
  md = mdLines.join("\n").trim();

  if (headline && !md.startsWith("#")) {
    md = `# ${headline}\n\n${md}`;
  }

  // Ensure story and why-matters headings exist (insert above first bullet / before trailing commentary).
  const mdParts = md.split("\n");
  const firstBulletIdx = mdParts.findIndex((line) => line.trimStart().startsWith("- "));
  if (firstBulletIdx >= 0 && !md.toLowerCase().includes(mdHeadingStories.toLowerCase())) {
    // Insert heading above bullets if missing.
    mdParts.splice(firstBulletIdx, 0, mdHeadingStories, "");
  }
  const mdLower = mdParts.join("\n").toLowerCase();
  if (!mdLower.includes("## neden") && !mdLower.includes("## why")) {
    // Try to find an existing why-matters sentence, otherwise append a safe generic.
    const whyIdx = mdParts.findIndex((line) => line.toLowerCase().includes("neden önemli") || line.toLowerCase().includes("why it matters"));
    const whyText = whyIdx >= 0
      ? mdParts.splice(whyIdx, 1)[0]
      : (lang === "tr"
        ? "Bu gelismeler EV/SDV/Batarya ekosisteminde teknoloji, uretim ve tedarik zinciri kararlarini etkileyebilir."
        : "These developments can influence EV/SDV/Battery technology, manufacturing, and supply chain decisions.");
    mdParts.push("", mdHeadingWhy, whyText);
  }
  md = mdParts.join("\n").replace(/\n{3,}/g, "\n\n").trim();

  // Text normalization.
  let text = String(parsed.content_text || "").trim();
  let textLines = text.split("\n");
  textLines = injectCitationsByUrl(textLines, catalog);
  text = textLines.join("\n").trim();
  if (headline && !text.toLowerCase().startsWith(headline.toLowerCase())) {
    text = `${headline}\n\n${text}`;
  }
  if (!text.toLowerCase().includes(textHeadingStories.toLowerCase())) {
    const bulletIdx = text.split("\n").findIndex((line) => line.trimStart().startsWith("- "));
    if (bulletIdx >= 0) {
      const lines = text.split("\n");
      lines.splice(bulletIdx, 0, textHeadingStories, "");
      text = lines.join("\n");
    }
  }
  if (!text.toLowerCase().includes("neden") && !text.toLowerCase().includes("why")) {
    const safe = lang === "tr"
      ? "Bu gelismeler EV/SDV/Batarya ekosisteminde teknoloji, uretim ve tedarik zinciri kararlarini etkileyebilir."
      : "These developments can influence EV/SDV/Battery technology, manufacturing, and supply chain decisions.";
    text = `${text}\n\n${textHeadingWhy}\n${safe}`;
  }
  text = text.replace(/\n{3,}/g, "\n\n").trim();

  return {
    headline: headline || "Daily EV Briefing",
    content_markdown: md,
    content_text: text,
  };
}

function forceRepairRefineContent(
  parsed: { headline: string; content_markdown: string; content_text: string },
  args: RefineNewsletterArgs,
): { headline: string; content_markdown: string; content_text: string } {
  const lang = String(args.targetLanguage || "en").trim().toLowerCase();
  const headline = String(parsed.headline || "").trim() || (lang === "tr" ? "Gunluk EV Bulteni" : "Daily EV Briefing");

  const mdHeadingStories = lang === "tr" ? "## Bugunun Ozetleri" : "## Top Stories";
  const mdHeadingWhy = lang === "tr" ? "## Neden Onemli (EV/SDV/Batarya)" : "## Why It Matters (EV/SDV/Battery)";
  const textHeadingStories = lang === "tr" ? "Bugunun Ozetleri" : "Top Stories";
  const textHeadingWhy = lang === "tr" ? "Neden Onemli (EV/SDV/Batarya)" : "Why It Matters (EV/SDV/Battery)";

  const catalog = (args.citationCatalog || [])
    .map((item, idx) => ({
      citation_id: normalizeCitationId(item.citation_id, idx),
      url: String(item.url || ""),
      title: String(item.title || ""),
    }))
    .filter((item) => item.url);

  const sourceByCitation = new Map<string, RefineSourceArticle>();
  for (const entry of args.sourceArticles || []) {
    const id = normalizeCitationId(entry.citation_id, 0);
    sourceByCitation.set(id, entry);
  }

  const compact = (value: string) => String(value || "").replace(/\s+/g, " ").trim();
  const bulletsMd = catalog.map((item) => {
    const src = sourceByCitation.get(item.citation_id);
    const summary = compact(String(src?.summary || "")) || compact(String(src?.title || "")) || compact(item.title) || "News update.";
    return `- [${item.citation_id}] ${summary} ([source](${item.url}))`;
  });
  const bulletsText = catalog.map((item) => {
    const src = sourceByCitation.get(item.citation_id);
    const summary = compact(String(src?.summary || "")) || compact(String(src?.title || "")) || compact(item.title) || "News update.";
    return `- [${item.citation_id}] ${summary} (${item.url})`;
  });

  const mdLower = String(parsed.content_markdown || "").toLowerCase();
  const txtLower = String(parsed.content_text || "").toLowerCase();
  const existingWhy = (() => {
    const line = String(parsed.content_markdown || "")
      .split("\n")
      .find((l) => l.toLowerCase().includes("neden önemli") || l.toLowerCase().includes("why it matters"));
    return compact(line || "");
  })();
  const fallbackWhy = lang === "tr"
    ? "Bu gelismeler EV/SDV/Batarya ekosisteminde teknoloji, uretim ve tedarik zinciri kararlarini etkileyebilir."
    : "These developments can influence EV/SDV/Battery technology, manufacturing, and supply chain decisions.";
  const why = existingWhy || (mdLower.includes("neden") || mdLower.includes("why") || txtLower.includes("neden") || txtLower.includes("why")
    ? fallbackWhy
    : fallbackWhy);

  const content_markdown = [
    `# ${headline}`,
    "",
    mdHeadingStories,
    ...bulletsMd,
    "",
    mdHeadingWhy,
    why,
  ].join("\n").trim();

  const content_text = [
    headline,
    "",
    textHeadingStories,
    ...bulletsText,
    "",
    textHeadingWhy,
    why,
  ].join("\n").trim();

  return { headline, content_markdown, content_text };
}

export async function refineNewsletterVariant(args: RefineNewsletterArgs): Promise<RefineNewsletterResult> {
  const provider = env.LLM_PROVIDER;
  if (provider === "none") {
    throw new NewsletterRefineError(
      "LLM_PROVIDER is 'none'; set LLM_PROVIDER=huggingface and configure HUGGINGFACE_API_KEY for Turkish refinement",
    );
  }

  const prompt = buildRefinePrompt(args);

  type Provider = "openai" | "xai" | "ollama" | "huggingface";
  const primary = provider as Provider;
  const providerChain: Array<{ provider: Provider; fallbackFrom?: Provider }> = [{ provider: primary }];

  // Fallback: if Hugging Face YTU Turkish fails, try OpenAI if configured.
  // This is intentionally limited to HF -> OpenAI to match the requested behavior.
  if (primary === "huggingface" && env.OPENAI_API_KEY) {
    providerChain.push({ provider: "openai", fallbackFrom: "huggingface" });
  }

  const runProvider = async (activeProvider: Provider, activePrompt: string) => {
    if (activeProvider === "openai" || activeProvider === "xai") {
      return callOpenAICompatible({ provider: activeProvider, prompt: activePrompt });
    }
    if (activeProvider === "ollama") {
      return callOllama(activePrompt);
    }
    if (activeProvider === "huggingface") {
      return callHuggingFace(activePrompt);
    }
    throw new NewsletterRefineError(`Unsupported LLM provider: ${activeProvider}`);
  };

  const retryPrompt = [
    prompt,
    "Important correction:",
    "Return ONLY valid JSON object with exact keys headline, content_markdown, content_text.",
    "Do not add explanations, code fences, or extra keys.",
  ].join("\n\n");

  let lastError: unknown = null;
  const providerErrors: Array<{ provider: Provider; message: string }> = [];
  let parsed: { headline: string; content_markdown: string; content_text: string } | null = null;
  let usedProvider: Provider = primary;
  let fallbackFrom: Provider | undefined;

  for (const entry of providerChain) {
    try {
      usedProvider = entry.provider;
      fallbackFrom = entry.fallbackFrom;

      let rawContent = await runProvider(entry.provider, prompt);
      parsed = parseRefineModelJson(rawContent);

      if (!parsed) {
        rawContent = await runProvider(entry.provider, retryPrompt);
        parsed = parseRefineModelJson(rawContent);
      }

      if (!parsed) {
        throw new NewsletterRefineError(
          `Refine model did not return valid JSON content (provider=${entry.provider}). Ensure the selected model supports instruction-following.`,
        );
      }

      // Always build the story list deterministically from source articles + citations to prevent link/content mismatches.
      // The model can still influence headline/why-matters text (if present), but the cited bullets stay grounded.
      parsed = forceRepairRefineContent(parsed, args);
      const issues = validateRefineOutput(parsed, args);
      if (issues.length) {
        // Deterministic repair so the editor workflow isn't blocked by a model's formatting drift.
        parsed = forceRepairRefineContent(parsed, args);
        const issues2 = validateRefineOutput(parsed, args);
        if (issues2.length) {
          throw new NewsletterRefineError(
            `Refine output failed validation after repair (provider=${entry.provider}): ${issues2.join("; ")}`,
          );
        }
      }

      break;
    } catch (error) {
      lastError = error;
      providerErrors.push({
        provider: entry.provider,
        message: String(error instanceof Error ? error.message : error),
      });
      parsed = null;
    }
  }

  if (!parsed) {
    const compact = providerErrors
      .map((entry) => `${entry.provider}: ${entry.message}`.replace(/\s+/g, " ").trim())
      .join(" | ");
    // Last-resort deterministic fallback so the editor workflow stays local-first even when LLM output is malformed.
    // This preserves citations/links and a readable structure, but may be less fluent than a model-based rewrite.
    const repaired = forceRepairRefineContent(
      {
        headline: String(args.sourceHeadline || "").trim() || (args.targetLanguage === "tr" ? "Gunluk EV Bulteni" : "Daily EV Briefing"),
        content_markdown: "",
        content_text: "",
      },
      args,
    );
    const covered = ensureCitationCoverageForRefine(
      repaired.content_markdown,
      repaired.content_text,
      args.citationCatalog,
      args.targetLanguage,
    );
    return {
      headline: repaired.headline,
      contentMarkdown: covered.markdown,
      contentText: covered.text,
      provider: "local_repair",
      promptSnapshot: {
        provider: "local_repair",
        requested_provider: provider,
        provider_errors: providerErrors,
        ...(compact ? { error_summary: compact } : {}),
      },
    };
  }

  const covered = ensureCitationCoverageForRefine(
    parsed.content_markdown,
    parsed.content_text,
    args.citationCatalog,
    args.targetLanguage,
  );

  return {
    headline: parsed.headline,
    contentMarkdown: covered.markdown,
    contentText: covered.text,
    provider: usedProvider,
    promptSnapshot: getProviderPromptSnapshot(usedProvider, prompt, args, { fallbackFrom }),
  };
}
