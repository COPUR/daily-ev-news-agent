import { env as runtimeEnv } from "../../config/env.js";
import { EDITORIAL_COMMUNICATION_SKILL_VERSION } from "../editorialStyle/editorialCommunication.js";
import { Den5n1kRewriteError, type Den5n1kConfig } from "./types.js";

const DEFAULT_MIN_DURATION_SECONDS = 15;
const DEFAULT_MAX_DURATION_SECONDS = 45;
const DEFAULT_TARGET_DURATION_SECONDS = 43;
const FORBIDDEN_HOSTED_LLM_HOSTS = new Set([
  "api.openai.com",
  "api.x.ai",
  "api.anthropic.com",
  "router.huggingface.co",
]);

function parseBoundedInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(num)));
}

function parseForbiddenTerms(env: Record<string, string | undefined>): string[] {
  const raw = String(
    env.DEN_VIDEO_EDITORIAL__CONFIG__ANONYMITY__FORBIDDEN_TERMS
    || env.DEN_EDITORIAL_ANONYMITY_FORBIDDEN_TERMS
    || "",
  );
  if (!raw.trim()) return [];
  const trimmed = raw.trim();
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.map((item) => String(item || "").trim()).filter(Boolean);
      }
    } catch {
      // Fallback to CSV parsing when not valid JSON.
    }
  }
  return trimmed.split(",").map((term) => term.trim()).filter(Boolean);
}

export function assertLocalOllamaEndpointUrl(rawUrl: string): string {
  const clean = String(rawUrl || "").trim();
  let parsed: URL;
  try {
    parsed = new URL(clean);
  } catch {
    throw new Den5n1kRewriteError("Ollama endpoint URL is invalid", "invalid_ollama_url");
  }
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new Den5n1kRewriteError("Ollama endpoint URL failed transport validation", "invalid_ollama_url");
  }
  if (FORBIDDEN_HOSTED_LLM_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Den5n1kRewriteError(
      `DEN-98 allows free local Ollama only; hosted LLM host "${parsed.hostname}" is forbidden`,
      "paid_llm_forbidden",
    );
  }
  return clean;
}

export function readDen5n1kConfig(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): Den5n1kConfig {
  const minDurationSeconds = parseBoundedInt(
    env.DEN_VIDEO_EDITORIAL__STORY_PIPELINE__SCRIPT_5N1K__MIN_DURATION_S
    ?? env.DEN_VIDEO_MEDIA__STORY_PIPELINE__SCRIPT_5N1K__MIN_DURATION_S
    ?? env.DEN_5N1K_SCRIPT_MIN_SECONDS,
    DEFAULT_MIN_DURATION_SECONDS,
    5,
    120,
  );
  const maxDurationSeconds = parseBoundedInt(
    env.DEN_VIDEO_EDITORIAL__STORY_PIPELINE__SCRIPT_5N1K__MAX_DURATION_S
    ?? env.DEN_VIDEO_MEDIA__STORY_PIPELINE__SCRIPT_5N1K__MAX_DURATION_S
    ?? env.DEN_5N1K_SCRIPT_MAX_SECONDS,
    DEFAULT_MAX_DURATION_SECONDS,
    minDurationSeconds,
    180,
  );
  const targetDurationSeconds = parseBoundedInt(
    env.DEN_VIDEO_EDITORIAL__STORY_PIPELINE__SCRIPT_5N1K__TARGET_DURATION_S
    ?? env.DEN_VIDEO_MEDIA__STORY_PIPELINE__SCRIPT_5N1K__TARGET_DURATION_S,
    Math.min(DEFAULT_TARGET_DURATION_SECONDS, maxDurationSeconds),
    minDurationSeconds,
    maxDurationSeconds,
  );

  const ollamaBaseUrl = assertLocalOllamaEndpointUrl(
    String(env.OLLAMA_BASE_URL || env.LOCAL_LLM_BASE_URL || runtimeEnv.OLLAMA_BASE_URL).trim(),
  );

  return {
    provider: "ollama",
    ollamaBaseUrl,
    ollamaModel: String(env.OLLAMA_MODEL || env.LOCAL_LLM_MODEL || runtimeEnv.OLLAMA_MODEL).trim(),
    minDurationSeconds,
    maxDurationSeconds,
    targetDurationSeconds,
    templateVersion: EDITORIAL_COMMUNICATION_SKILL_VERSION,
    tone: String(
      env.DEN_VIDEO_EDITORIAL__CONFIG__EDITORIAL_PROFILE__TONE
      || "Doğal, bilgi dolu, öğretici ve ölçülü Türkiye Türkçesi",
    ).trim(),
    persona: String(
      env.DEN_VIDEO_EDITORIAL__CONFIG__EDITORIAL_PROFILE__PERSONA
      || "Concise, factual EV newsroom editor",
    ).trim(),
    forbiddenTerms: parseForbiddenTerms(env),
  };
}
