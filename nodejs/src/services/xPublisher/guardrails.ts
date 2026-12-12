import { containsPublishingSecret } from "../newsPublishing/guardrails.js";
import type { XPublishPackageInput } from "./types.js";

const URL_LIKE_RE = /(?:https?:\/\/[^\s]+|\bt\.co\/[^\s]*|\bwww\.[^\s]+)/gi;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const PHONE_RE = /(?:\+?\d[\d\s().-]{7,}\d)/;
const HASHTAG_RE = /(?:^|\s)#[\p{L}\p{N}_]+/gu;
const EMOJI_RE = /\p{Extended_Pictographic}/gu;
const SENSITIVE_QUERY_KEYS = new Set(["token", "access_token", "refresh_token", "code", "secret", "api_key", "key", "password"]);

export class XPublisherGuardrailError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "XPublisherGuardrailError";
  }
}

export function assertSafeSourceUrl(rawUrl: string): string {
  const candidate = String(rawUrl || "").trim();
  if (!candidate || /[\r\n\0\s]/.test(candidate)) {
    throw new XPublisherGuardrailError("Approved sourceUrl must be a clean single URL");
  }
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new XPublisherGuardrailError("Approved sourceUrl is malformed");
  }
  if (!["https:", "http:"].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new XPublisherGuardrailError("Approved sourceUrl must use http/https without credentials");
  }
  for (const key of parsed.searchParams.keys()) {
    if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
      throw new XPublisherGuardrailError("Approved sourceUrl contains forbidden sensitive query key");
    }
  }
  return parsed.toString();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function assertCleanCopy(text: string, label: string, forbiddenTerms: readonly string[]): void {
  const trimmed = String(text || "").trim();
  if (!trimmed) {
    throw new XPublisherGuardrailError(`${label} must not be empty`);
  }
  if (containsPublishingSecret(trimmed) || EMAIL_RE.test(trimmed) || PHONE_RE.test(trimmed.replace(/https?:\/\/[^\s]+/gi, " "))) {
    throw new XPublisherGuardrailError(`${label} triggered DLP secret/PII check`);
  }
  const lower = trimmed.toLocaleLowerCase("tr-TR");
  for (const term of forbiddenTerms) {
    const clean = term.trim().toLocaleLowerCase("tr-TR");
    if (!clean) continue;
    const boundaryRe = new RegExp(`(?:^|[^\\p{L}\\p{N}_])${escapeRegExp(clean)}(?=$|[^\\p{L}\\p{N}_])`, "u");
    if (boundaryRe.test(lower)) {
      throw new XPublisherGuardrailError(`${label} triggered anonymity term guardrail`);
    }
  }
}

export function validatePublishPackageContent(
  input: Pick<XPublishPackageInput, "mainText" | "replyText" | "sourceUrl" | "poll">,
  rules: {
    maxMainChars: number;
    maxHashtags: number;
    maxEmoji: number;
    forbiddenTerms: readonly string[];
  },
): { safeSourceUrl: string } {
  const main = String(input.mainText || "").trim();
  assertCleanCopy(main, "mainText", rules.forbiddenTerms);
  if ([...main].length > rules.maxMainChars) {
    throw new XPublisherGuardrailError(`mainText exceeds max length ${rules.maxMainChars}`);
  }
  if ((main.match(URL_LIKE_RE) ?? []).length > 0 || main.toLowerCase().includes("t.co")) {
    throw new XPublisherGuardrailError("url_in_main_post=false: main post must not contain any URL");
  }
  const hashtags = main.match(HASHTAG_RE) ?? [];
  if (hashtags.length > rules.maxHashtags) {
    throw new XPublisherGuardrailError(`mainText exceeds maxHashtags (${rules.maxHashtags})`);
  }
  const emoji = main.match(EMOJI_RE) ?? [];
  if (emoji.length > rules.maxEmoji) {
    throw new XPublisherGuardrailError(`mainText exceeds maxEmoji (${rules.maxEmoji})`);
  }

  const safeSourceUrl = assertSafeSourceUrl(input.sourceUrl);
  const reply = String(input.replyText || "").trim();
  assertCleanCopy(reply, "replyText", rules.forbiddenTerms);
  if ([...reply].length > rules.maxMainChars) {
    throw new XPublisherGuardrailError(`replyText exceeds max length ${rules.maxMainChars}`);
  }
  const replyUrlLike = reply.match(URL_LIKE_RE) ?? [];
  const replyUrls = reply.match(/https?:\/\/[^\s]+/gi) ?? [];
  if (replyUrlLike.length !== 1 || replyUrls.length !== 1 || replyUrls[0] !== safeSourceUrl) {
    throw new XPublisherGuardrailError("Reply thread must contain exactly one approved sourceUrl");
  }

  if (input.poll) {
    const q = String(input.poll.question || "").trim();
    assertCleanCopy(q, "poll.question", rules.forbiddenTerms);
    if ([...q].length > rules.maxMainChars) {
      throw new XPublisherGuardrailError(`poll.question exceeds max length ${rules.maxMainChars}`);
    }
    if ((q.match(URL_LIKE_RE) ?? []).length > 0 || /\bt\.co\b/i.test(q)) {
      throw new XPublisherGuardrailError("Poll question must not contain any URL");
    }
    const opts = input.poll.options;
    if (!Array.isArray(opts) || opts.length < 2 || opts.length > 4) {
      throw new XPublisherGuardrailError("Poll must contain between 2 and 4 options");
    }
    for (const opt of opts) {
      const cleanOpt = String(opt || "").trim();
      if (!cleanOpt || [...cleanOpt].length > 25) {
        throw new XPublisherGuardrailError("Each poll option must be 1..25 characters");
      }
      if ((cleanOpt.match(URL_LIKE_RE) ?? []).length > 0 || /\bt\.co\b/i.test(cleanOpt)) {
        throw new XPublisherGuardrailError("Poll option must not contain any URL");
      }
      assertCleanCopy(cleanOpt, "poll.option", rules.forbiddenTerms);
    }
    const duration = input.poll.durationMinutes ?? 1440;
    if (!Number.isInteger(duration) || duration < 5 || duration > 10_080) {
      throw new XPublisherGuardrailError("Poll durationMinutes must be an integer between 5 and 10080");
    }
  }

  return { safeSourceUrl };
}
