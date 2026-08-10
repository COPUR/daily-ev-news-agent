import { randomBytes } from "node:crypto";

export function buildLocalRuntimeEnv(
  baseEnv,
  createSecret = () => randomBytes(48).toString("base64url"),
) {
  const runtimeEnv = { ...baseEnv };
  const production = String(runtimeEnv.NODE_ENV || "").trim().toLowerCase() === "production";
  const configuredSecret = String(runtimeEnv.INTERNAL_AUTH_JWT_SECRET || "").trim();
  const configuredTokenTtl = String(runtimeEnv.INTERNAL_AUTH_TOKEN_TTL_SECONDS || "").trim();

  if (!configuredTokenTtl) {
    runtimeEnv.INTERNAL_AUTH_TOKEN_TTL_SECONDS = "10800";
  }

  if (!production && !configuredSecret) {
    runtimeEnv.INTERNAL_AUTH_JWT_SECRET = createSecret();
  }

  if (!production && !String(runtimeEnv.NEWS_SOURCE_WORKER_ENABLED || "").trim()) {
    runtimeEnv.NEWS_SOURCE_WORKER_ENABLED = "true";
  }

  const provider = String(runtimeEnv.LLM_PROVIDER || "").trim().toLowerCase();
  if (!production && provider === "ollama" && !String(runtimeEnv.OLLAMA_BASE_URL || "").trim()) {
    const endpoint = String(runtimeEnv.LOCAL_LLM_ENDPOINT || "http://127.0.0.1:11434").trim();
    try {
      runtimeEnv.OLLAMA_BASE_URL = new URL(endpoint).origin;
    } catch {
      runtimeEnv.OLLAMA_BASE_URL = "http://127.0.0.1:11434";
    }
  }

  return runtimeEnv;
}
