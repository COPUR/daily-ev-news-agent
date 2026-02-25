import { config as loadEnv } from "dotenv";
import path from "node:path";
import { z } from "zod";

loadEnv({ path: path.resolve(process.cwd(), ".env") });

const schema = z.object({
  APP_NAME: z.string().default("Daily EV News Agent (Node)"),
  APP_HOST: z.string().default("0.0.0.0"),
  APP_PORT: z.coerce.number().default(8000),
  DATABASE_URL: z.string().default("file:./data/ev_news_node.db"),
  LOG_LEVEL: z.string().default("verbose"),
  RUNTIME_SECRETS_MASTER_KEY: z.string().optional(),

  USER_AGENT: z.string().default("DailyEVNewsAgentNode/1.0 (+local-first)"),
  REQUEST_TIMEOUT_SECONDS: z.coerce.number().default(25),
  REQUEST_RATE_LIMIT_SECONDS: z.coerce.number().default(1.5),

  INGEST_LOOKBACK_DAYS: z.coerce.number().default(3),

  ENRICH_MAX_PER_RUN: z.coerce.number().default(250),
  ENRICH_CONCURRENCY: z.coerce.number().default(6),
  PIPELINE_STALE_RUN_MINUTES: z.coerce.number().default(15),

  EXTRACTION_MIN_CHARS: z.coerce.number().default(800),
  EXTRACTION_JS_RENDER_FALLBACK: z.coerce.boolean().default(true),

  DAILY_POST_HOUR_UTC: z.coerce.number().default(0),
  DAILY_POST_MINUTE_UTC: z.coerce.number().default(5),
  DAILY_ITEMS_MIN: z.coerce.number().default(3),
  DAILY_ITEMS_MAX: z.coerce.number().default(7),
  DAILY_ITEMS_DEFAULT: z.coerce.number().default(5),

  LLM_PROVIDER: z.enum(["none", "openai", "ollama", "huggingface", "xai"]).default("none"),
  DAILY_POST_LANGUAGE: z.enum(["en", "tr"]).default("en"),
  OPENAI_API_KEY: z.string().optional(),
  OPENAI_MODEL: z.string().default("gpt-4o-mini"),
  OLLAMA_BASE_URL: z.string().default("http://localhost:11434"),
  OLLAMA_MODEL: z.string().default("llama3.1:8b"),
  HUGGINGFACE_API_KEY: z.string().optional(),
  HUGGINGFACE_MODEL_ID: z.string().default("ytu-ce-cosmos/turkish-gpt2-large-750m-instruct-v0.1"),
  // Optional: if set, run Hugging Face prompts against a user-provisioned endpoint (Inference Endpoints / TGI / vLLM).
  // This is required for models not served by the router hf-inference (e.g. Turkish-Gemma-9b-* currently returns 404).
  HUGGINGFACE_ENDPOINT_URL: z.string().optional(),
  // Defaults aligned with ytu-ce-cosmos/Turkish-Gemma-9b-* guidance (avoid greedy decoding).
  HUGGINGFACE_TEMPERATURE: z.coerce.number().default(0.6),
  HUGGINGFACE_TOP_P: z.coerce.number().default(0.95),
  HUGGINGFACE_TOP_K: z.coerce.number().default(20),
  HUGGINGFACE_MIN_P: z.coerce.number().default(0),
  // OpenAI-compatible local model endpoint (llama.cpp `llama-server`, vLLM, etc).
  // Used by the dashboard Local LLM tab and ad-hoc per-article localization runs.
  // Also supports native Ollama base URLs (e.g. http://127.0.0.1:11434) via /api/chat fallback.
  LOCAL_LLM_BASE_URL: z.string().default("http://127.0.0.1:11434"),
  LOCAL_LLM_MODEL: z.string().default("ytu-ce-cosmos/Turkish-Gemma-9b-T1"),
  LOCAL_LLM_API_KEY: z.string().optional(),
  LOCAL_LLM_TIMEOUT_SECONDS: z.coerce.number().default(300),
  XAI_API_KEY: z.string().optional(),
  XAI_BASE_URL: z.string().default("https://api.x.ai/v1"),
  XAI_MODEL: z.string().default("grok-4-0709"),

  TWITTER_BEARER_TOKEN: z.string().optional(),
  TWITTER_API_KEY: z.string().optional(),
  TWITTER_API_SECRET: z.string().optional(),
  TWITTER_ACCESS_TOKEN: z.string().optional(),
  TWITTER_ACCESS_TOKEN_SECRET: z.string().optional(),
  TWITTER_POST_HANDLE: z.string().optional(),

  SERPER_API_KEY: z.string().optional(),
  SERPER_ENDPOINT: z.string().default("https://google.serper.dev/search"),

  INTERNAL_AUTH_USERNAME: z.string().optional(),
  INTERNAL_AUTH_PASSWORD: z.string().optional(),
  INTERNAL_AUTH_PASSWORD_HASH: z.string().optional(),
  INTERNAL_AUTH_JWT_SECRET: z.string().optional(),
  INTERNAL_AUTH_TOKEN_TTL_SECONDS: z.coerce.number().default(900),
  INTERNAL_AUTH_MAX_FAILED_ATTEMPTS: z.coerce.number().default(5),
  INTERNAL_AUTH_LOCKOUT_SECONDS: z.coerce.number().default(300),
  INTERNAL_AUTH_MIN_RESPONSE_MS: z.coerce.number().default(250),
  INTERNAL_AUTH_RATE_LIMIT_WINDOW_SECONDS: z.coerce.number().default(60),
  INTERNAL_AUTH_RATE_LIMIT_MAX_REQUESTS: z.coerce.number().default(20),
  INTERNAL_AUTH_RATE_LIMIT_BLOCK_SECONDS: z.coerce.number().default(300),
  INTERNAL_AUTH_REQUIRE_PRIVATE_NETWORK: z.string().default("true"),
  INTERNAL_AUTH_ISSUER: z.string().default("daily-ev-news-agent.internal"),
  INTERNAL_AUTH_AUDIENCE: z.string().default("internal-api"),
  SYSTEM_SECRETS_REQUIRE_INTERNAL_AUTH: z.string().default("true"),

  NEWSLETTER_NOSQL_PATH: z.string().default("./.runtime/newsletter_documents.json"),
  CPO_PRICING_NOSQL_PATH: z.string().default("./.runtime/cpo_pricing_engine.json"),
  CPO_CATALOG_CSV_PATH: z.string().default("./data/cpo/epdk_licenses_2026-02-25.csv"),
  CPO_SCRAPER_ENABLEMENT_PATH: z.string().default("./config/cpo-scraper-enablement.json"),
  CPO_ENGINE_INSTANCE_ID: z.string().optional(),
  CPO_ENGINE_SHARD_COUNT: z.coerce.number().default(1),
  CPO_ENGINE_SHARD_INDEX: z.coerce.number().default(0),
  CPO_PIPELINE_LOCK_ENABLED: z.string().default("true"),
  CPO_PIPELINE_LOCK_TTL_MS: z.coerce.number().default(600000),
  CPO_PIPELINE_LOCK_NAME: z.string().default("cpo_pricing_pipeline_sources"),
  SUPPORTED_SCRAPE_LANGUAGES_CSV: z
    .string()
    .default("en,tr,zh,ru,uk,fr,de,es,it,pt,nl,pl,sv,no,fi,da,cs,ro,hu,el,bg,sr,hr,sk,sl,et,lv,lt"),
});

const parsed = schema.parse(process.env);

const allowedLogLevels = new Set(["trace", "debug", "info", "warn", "error", "fatal", "silent"]);
const rawLogLevel = String(parsed.LOG_LEVEL || "info").trim().toLowerCase();
const mappedLogLevel = rawLogLevel === "verbose" ? "debug" : rawLogLevel;
const resolvedLogLevel = allowedLogLevels.has(mappedLogLevel) ? mappedLogLevel : "info";
const verboseLogs = rawLogLevel === "verbose" || resolvedLogLevel === "debug" || resolvedLogLevel === "trace";

function parseBooleanFlag(value: unknown, fallback: boolean): boolean {
  const normalized = String(value ?? "").trim().toLowerCase();
  if (!normalized) return fallback;
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return fallback;
}

const secretsAuthEnabled = parseBooleanFlag(parsed.SYSTEM_SECRETS_REQUIRE_INTERNAL_AUTH, true);
const internalAuthRequirePrivateNetwork = parseBooleanFlag(parsed.INTERNAL_AUTH_REQUIRE_PRIVATE_NETWORK, true);
const cpoPipelineLockEnabled = parseBooleanFlag(parsed.CPO_PIPELINE_LOCK_ENABLED, true);

export const env = {
  ...parsed,
  LOG_LEVEL_RESOLVED: resolvedLogLevel,
  VERBOSE_LOGS: verboseLogs,
  SYSTEM_SECRETS_REQUIRE_INTERNAL_AUTH: secretsAuthEnabled,
  INTERNAL_AUTH_REQUIRE_PRIVATE_NETWORK: internalAuthRequirePrivateNetwork,
  CPO_PIPELINE_LOCK_ENABLED: cpoPipelineLockEnabled,
  DAILY_ITEMS: Math.max(parsed.DAILY_ITEMS_MIN, Math.min(parsed.DAILY_ITEMS_DEFAULT, parsed.DAILY_ITEMS_MAX)),
  SUPPORTED_SCRAPE_LANGUAGES: parsed.SUPPORTED_SCRAPE_LANGUAGES_CSV.split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean),
};
