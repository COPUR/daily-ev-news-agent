import { env } from "../../config/env.js";
import { llmGatewayService, type LlmGatewayMessage, type LlmGatewayProvider } from "../llmGateway/index.js";
import { resolveValidatedMediaUrl } from "./mediaGuardrails.js";
import type { ApprovedNewsContext, XPostRewriteAgentPort, XPostRewriteResult } from "./ports.js";
import { containsPublishingSecret } from "./guardrails.js";
import {
  buildSteerf0cusXPostPrompt,
  buildSteerf0cusXRevisionPrompt,
  hasInventedNumbers,
  STEERF0CUS_COMMUNICATION_SKILL_VERSION,
  steerf0cusXPostJsonSchema,
} from "../editorialStyle/steerf0cusCommunication.js";

const EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i;
const PHONE_RE = /(?:\+?\d[\s().-]*){9,}/;
const SENSITIVE_QUERY_KEY_RE = /(token|secret|signature|credential|password|api[_-]?key|access[_-]?key)/i;
const GENERIC_PR_STYLE_RE = /\b(?:heyecan verici gelişme|detaylar (?:için|yakında)|geleceği şekillendiriyor|dikkat çeken model)\b/i;
const FIRST_PERSON_CLAIM_RE = /\b(?:ben|biz|bence|bizce|gözlemledim|gözlemleyen\s+(?:bir\s+)?[^,.!?]{0,40}\s+olarak|denedim|test ettim|kullandım|sürdüm|yatırım yaptım|bizzat|nitelendiriyoruz|vurguluyorum|görüyoruz|değerlendiriyoruz)\b/i;
const FIRST_PERSON_EVIDENCE_RE = /\b(?:I observed|I tested|I used|I drove|gözlemledim|denedim|test ettim|kullandım|sürdüm|bizzat)\b/i;

export class XPostAgentError extends Error {}

function trimInput(value: unknown, max: number): string {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  return text.length <= max ? text : `${text.slice(0, max - 3)}...`;
}

function assertSourceUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new XPostAgentError("Approved news has an invalid source URL");
  }
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new XPostAgentError("Approved news source URL failed safety validation");
  }
  if ([...parsed.searchParams.keys()].some((key) => SENSITIVE_QUERY_KEY_RE.test(key))) {
    throw new XPostAgentError("Approved news source URL contains sensitive query parameters");
  }
  return rawUrl.trim();
}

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

function compactPolicyAudit(audit: any): Record<string, unknown> {
  if (!audit || typeof audit !== "object") return {};
  return {
    policy_version: audit.policyVersion ?? null,
    decision: audit.decision ?? null,
    prompt_sha256: audit.prompt?.sha256 ?? null,
    prompt_blocked_clauses: audit.prompt?.evaluation?.blockedClauseIds ?? [],
    response_sha256: audit.response?.sha256 ?? null,
    response_blocked_clauses: audit.response?.evaluation?.blockedClauseIds ?? [],
    duration_ms: audit.durationMs ?? null,
  };
}

export type XPostRewriteAgentOptions = {
  localOnly?: boolean;
  localModel?: string;
};

function providerChain(preferVision: boolean, options: XPostRewriteAgentOptions): LlmGatewayProvider[] {
  if (options.localOnly) return ["ollama"];
  const chain: LlmGatewayProvider[] = [];
  const add = (provider: LlmGatewayProvider) => {
    if (!chain.includes(provider)) chain.push(provider);
  };
  if (preferVision && env.OPENAI_API_KEY) add("openai");
  if (preferVision && env.XAI_API_KEY) add("xai");
  if (env.LLM_PROVIDER !== "none") add(env.LLM_PROVIDER);
  if (env.OPENAI_API_KEY) add("openai");
  if (env.XAI_API_KEY) add("xai");
  if (env.HUGGINGFACE_API_KEY) add("huggingface");
  add("local");
  return chain;
}

function modelFor(provider: LlmGatewayProvider, options: XPostRewriteAgentOptions): string | undefined {
  if ((provider === "local" || provider === "ollama") && options.localModel) return options.localModel;
  if (provider === "openai") return env.OPENAI_MODEL;
  if (provider === "xai") return env.XAI_MODEL;
  if (provider === "huggingface") return env.HUGGINGFACE_MODEL_ID;
  if (provider === "ollama") return env.OLLAMA_MODEL;
  return options.localModel || env.LOCAL_LLM_MODEL;
}

export class XPostRewriteAgent implements XPostRewriteAgentPort {
  constructor(private readonly options: XPostRewriteAgentOptions = {}) {}

  async rewrite(context: ApprovedNewsContext): Promise<XPostRewriteResult> {
    const sourceUrl = assertSourceUrl(context.url);
    const safeInput = {
      title: trimInput(context.title, 500),
      summary: trimInput(context.summary, 1800),
      fullText: trimInput(context.fullText, 6_000),
      extractedFacts: context.extractedFacts ?? null,
      entities: context.entities ?? null,
      topic: trimInput(context.topic, 100),
      sourceUrl,
    };
    if (containsPublishingSecret(safeInput) || EMAIL_RE.test(safeInput.title) || EMAIL_RE.test(safeInput.summary)) {
      throw new XPostAgentError("Approved news input failed DLP validation");
    }

    const mediaUrl = await resolveValidatedMediaUrl(context.rawPayload);
    const userText = buildSteerf0cusXPostPrompt({
      language: context.language,
      topic: safeInput.topic,
      title: safeInput.title,
      summary: safeInput.summary,
      fullText: safeInput.fullText,
      facts: safeInput.extractedFacts,
      entities: safeInput.entities,
      url: sourceUrl,
      editorialPersona: env.EDITORIAL_PERSONA,
      maxCharacters: env.X_PREMIUM_POST_MAX_CHARACTERS,
    });
    const grounding = JSON.stringify({
      title: safeInput.title,
      summary: safeInput.summary,
      fullText: safeInput.fullText,
      facts: safeInput.extractedFacts,
      entities: safeInput.entities,
    });

    let safeFailure = "provider_failure";
    for (const provider of providerChain(Boolean(mediaUrl), this.options)) {
      const visionCapable = Boolean(mediaUrl) && (provider === "openai" || provider === "xai");
      const userContent: LlmGatewayMessage["content"] = visionCapable
        ? [
            { type: "text", text: userText },
            { type: "image_url", image_url: { url: mediaUrl!, detail: "low" } },
          ]
        : userText;
      try {
        const response = await llmGatewayService.runChat({
          provider,
          model: modelFor(provider, this.options),
          endpointUrl: provider === "local" ? env.LOCAL_LLM_BASE_URL : undefined,
          messages: [
            {
              role: "system",
              content: `You are a guarded EV engineering-analysis editor. Apply ${STEERF0CUS_COMMUNICATION_SKILL_VERSION}; evidence fidelity and the output contract are mandatory.`,
            },
            { role: "user", content: userContent },
          ],
          temperature: 0.2,
          maxTokens: 1200,
          format: "json",
          jsonSchema: steerf0cusXPostJsonSchema(env.X_PREMIUM_POST_MAX_CHARACTERS),
          thinking: false,
          timeoutMs: provider === "local" || provider === "ollama"
            ? env.LOCAL_LLM_TIMEOUT_SECONDS * 1000
            : env.REQUEST_TIMEOUT_SECONDS * 1000,
        });
        const finalResponse = provider === "local" || provider === "ollama"
          ? await llmGatewayService.runChat({
              provider,
              model: modelFor(provider, this.options),
              endpointUrl: provider === "local" ? env.LOCAL_LLM_BASE_URL : undefined,
              messages: [
                {
                  role: "system",
                  content: "You are a fail-closed evidence editor. Remove unsupported claims; do not merely approve the candidate.",
                },
                {
                  role: "user",
                  content: buildSteerf0cusXRevisionPrompt({
                    title: safeInput.title,
                    summary: safeInput.summary,
                    fullText: safeInput.fullText,
                    facts: safeInput.extractedFacts,
                    entities: safeInput.entities,
                    url: sourceUrl,
                    candidate: response.content,
                    language: context.language,
                    maxCharacters: env.X_PREMIUM_POST_MAX_CHARACTERS,
                  }),
                },
              ],
              temperature: 0.1,
              maxTokens: 1200,
              format: "json",
              jsonSchema: steerf0cusXPostJsonSchema(env.X_PREMIUM_POST_MAX_CHARACTERS),
              thinking: false,
              timeoutMs: env.LOCAL_LLM_TIMEOUT_SECONDS * 1000,
            })
          : response;
        return {
          text: parseAndValidateXPost(finalResponse.content, sourceUrl, grounding),
          provider,
          model: finalResponse.model,
          mode: visionCapable ? "multimodal" : "text",
          mediaUrl: visionCapable ? mediaUrl : null,
          audit: {
            ...compactPolicyAudit(finalResponse.policyAudit),
            communication_skill_version: STEERF0CUS_COMMUNICATION_SKILL_VERSION,
            rewrite_passes: provider === "local" || provider === "ollama" ? 2 : 1,
            draft_policy_audit: provider === "local" || provider === "ollama"
              ? compactPolicyAudit(response.policyAudit)
              : undefined,
          },
        };
      } catch (error) {
        // Only fixed validation messages or an error class are retained. Provider
        // payloads, endpoints, source content, and credentials are never surfaced.
        safeFailure = error instanceof XPostAgentError
          ? error.message
          : (error instanceof Error ? error.name : "provider_failure");
      }
    }
    throw new XPostAgentError(`No configured rewrite model produced a policy-compliant X post (${safeFailure})`);
  }
}
