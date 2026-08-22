import { env } from "../../config/env.js";
import { hasInventedNumbers } from "../editorialStyle/steerf0cusCommunication.js";
import { containsPublishingSecret } from "./guardrails.js";

const EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i;
const PHONE_RE = /(?:\+?\d[\s().-]*){9,}/;
const GENERIC_PR_STYLE_RE = /\b(?:heyecan verici gelişme|detaylar (?:için|yakında)|geleceği şekillendiriyor|dikkat çeken model)\b/i;
const FIRST_PERSON_CLAIM_RE = /\b(?:ben|biz|bence|bizce|gözlemledim|gözlemleyen\s+(?:bir\s+)?[^,.!?]{0,40}\s+olarak|denedim|test ettim|kullandım|sürdüm|yatırım yaptım|bizzat|nitelendiriyoruz|vurguluyorum|görüyoruz|değerlendiriyoruz)\b/i;
const FIRST_PERSON_EVIDENCE_RE = /\b(?:I observed|I tested|I used|I drove|gözlemledim|denedim|test ettim|kullandım|sürdüm|bizzat)\b/i;

export class XPostAgentError extends Error {}

function cleanJsonText(value: string): string {
  return String(value || "").replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
}

export function parseAndValidateXPost(raw: string, sourceUrl: string, grounding = ""): string {
  const cleaned = cleanJsonText(raw);
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start < 0 || end <= start) throw new XPostAgentError("Rewrite agent returned invalid JSON");
    try {
      parsed = JSON.parse(cleaned.slice(start, end + 1));
    } catch {
      throw new XPostAgentError("Rewrite agent returned invalid JSON");
    }
  }
  const text: string = typeof (parsed as any)?.text === "string" ? String((parsed as any).text).trim() : "";
  if (!text) throw new XPostAgentError("Rewrite agent returned empty X post text");
  if ([...text].length > env.X_PREMIUM_POST_MAX_CHARACTERS) {
    throw new XPostAgentError("Rewrite agent exceeded the configured Premium X character limit");
  }
  const outputUrls = text.match(/https?:\/\/[^\s]+/gi) || [];
  if (outputUrls.some((url) => url !== sourceUrl) || outputUrls.length > 1) {
    throw new XPostAgentError("Rewrite agent output may contain only the exact approved source URL");
  }
  if (EMAIL_RE.test(text) || PHONE_RE.test(text)) throw new XPostAgentError("Rewrite agent output contains prohibited PII");
  if (containsPublishingSecret(text)) throw new XPostAgentError("Rewrite agent output contains secret-like data");
  if (GENERIC_PR_STYLE_RE.test(text)) throw new XPostAgentError("Rewrite agent output failed the communication style policy");
  if (FIRST_PERSON_CLAIM_RE.test(text) && !FIRST_PERSON_EVIDENCE_RE.test(grounding)) {
    throw new XPostAgentError("Rewrite agent output contains an unsupported first-person claim");
  }
  if ((text.match(/#[\p{L}\p{N}_]+/gu) ?? []).length > 2) {
    throw new XPostAgentError("Rewrite agent output contains too many hashtags");
  }
  if ((text.match(/\p{Extended_Pictographic}/gu) ?? []).length > 1) {
    throw new XPostAgentError("Rewrite agent output contains too many emoji");
  }
  if (grounding && hasInventedNumbers(text.replace(sourceUrl, ""), grounding)) {
    throw new XPostAgentError("Rewrite agent output contains an invented number");
  }
  return text;
}
