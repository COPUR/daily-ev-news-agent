import { prisma } from "../../db/client.js";
import type { NewsletterArticleVariantPort, NewsletterRunLogPort } from "./ports.js";

const SENSITIVE_KEY_RE = /(^|_)(api[_-]?key|access[_-]?token|refresh[_-]?token|bearer[_-]?token|token|secret|password)($|_)/i;
const SENSITIVE_KEY_EXACT_RE = /^authorization$/i;
const KNOWN_TOKEN_RE = /(hf_[A-Za-z0-9]{10,}|sk-[A-Za-z0-9_-]{10,}|ghp_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})/;
const JWT_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const BASE64ISH_RE = /^[A-Za-z0-9%+/_=-]{32,}$/;

function stringifyJson(value: unknown): string {
  return JSON.stringify(value ?? null);
}

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_EXACT_RE.test(key) || SENSITIVE_KEY_RE.test(key);
}

function looksLikeUrl(value: string): boolean {
  return /^https?:\/\//i.test(value) || /^www\./i.test(value);
}

function looksLikeSecretValue(value: string): boolean {
  const normalized = value.trim();
  if (!normalized || looksLikeUrl(normalized)) return false;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(normalized)) return false;
  if (/^[0-9a-f]{32}$/i.test(normalized) || /^[0-9a-f]{40}$/i.test(normalized) || /^[0-9a-f]{64}$/i.test(normalized)) return false;
  if (KNOWN_TOKEN_RE.test(normalized)) return true;
  if (JWT_RE.test(normalized) && normalized.length >= 60) return true;
  if (
    BASE64ISH_RE.test(normalized) &&
    !normalized.includes("{") &&
    !normalized.includes("}") &&
    !normalized.includes("[") &&
    !normalized.includes("]")
  ) {
    return true;
  }
  return false;
}

function redactSensitive(value: unknown): unknown {
  if (value == null) return value;
  if (typeof value === "string") {
    return looksLikeSecretValue(value) ? "[REDACTED]" : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSensitive(item));
  }
  if (typeof value === "object") {
    const output: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      output[key] = isSensitiveKey(key) ? "[REDACTED]" : redactSensitive(val);
    }
    return output;
  }
  return value;
}

export class NewsletterPrismaAdapter implements NewsletterArticleVariantPort, NewsletterRunLogPort {
  async findArticlesByIds(articleIds: number[]) {
    if (!articleIds.length) return [];
    return prisma.article.findMany({
      where: { id: { in: articleIds } },
    });
  }

  async upsertTurkishVariant(args: {
    article: any;
    sourceLanguage: string;
    tone: string;
    contextLevel: string;
    title: string;
    summary: string;
    provider: string;
    request: unknown;
    response: unknown;
  }): Promise<void> {
    await prisma.articleVariant.upsert({
      where: { articleId_language: { articleId: args.article.id, language: "tr" } },
      create: {
        articleId: args.article.id,
        sourceLanguage: args.sourceLanguage,
        language: "tr",
        tone: args.tone,
        contextLevel: args.contextLevel,
        title: args.title,
        summary: args.summary,
        fullText: null,
        provider: args.provider,
        requestJson: stringifyJson(redactSensitive(args.request)),
        responseJson: stringifyJson(redactSensitive(args.response)),
      },
      update: {
        sourceLanguage: args.sourceLanguage,
        tone: args.tone,
        contextLevel: args.contextLevel,
        title: args.title,
        summary: args.summary,
        provider: args.provider,
        requestJson: stringifyJson(redactSensitive(args.request)),
        responseJson: stringifyJson(redactSensitive(args.response)),
      },
    });
  }

  async runExists(runId: string): Promise<boolean> {
    if (!runId) return false;
    return Boolean(
      await prisma.pipelineRun.findUnique({
        where: { id: runId },
        select: { id: true },
      }),
    );
  }

  async appendLog(args: {
    runId: string;
    level: "info" | "warning" | "error";
    step: string;
    message: string;
    payload?: unknown;
  }): Promise<void> {
    if (!args.runId) return;
    await prisma.pipelineLog.create({
      data: {
        runId: args.runId,
        level: args.level,
        step: args.step,
        message: String(redactSensitive(args.message)),
        payloadJson: args.payload ? stringifyJson(redactSensitive(args.payload)) : null,
      },
    });
  }
}
