import { config as loadEnv } from "dotenv";
import path from "node:path";
import { z } from "zod";

loadEnv({ path: path.resolve(process.cwd(), ".env") });

const schema = z.object({
  APP_NAME: z.string().default("Daily EV News Agent (Node)"),
  APP_HOST: z.string().default("0.0.0.0"),
  APP_PORT: z.coerce.number().default(8000),
  CORS_ALLOWED_ORIGINS_CSV: z.string().default("*"),
  SERVE_DASHBOARD_STATIC: z.string().default("true"),
  DATABASE_URL: z.string().default("file:./prisma/data/ev_news_node.db"),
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
  LOCAL_LLM_MODEL: z.string().default("phi4:latest"),
  LOCAL_LLM_API_KEY: z.string().optional(),
  LOCAL_LLM_TIMEOUT_SECONDS: z.coerce.number().default(300),
  XAI_API_KEY: z.string().optional(),
  XAI_BASE_URL: z.string().default("https://api.x.ai/v1"),
  XAI_MODEL: z.string().default("grok-4-0709"),
  DEDUP_AI_PROVIDER: z.enum(["none", "local", "openai", "ollama"]).default("none"),
  DEDUP_AI_MODEL: z.string().optional(),
  DEDUP_AI_ENDPOINT_URL: z.string().optional(),
  DEDUP_AI_TIMEOUT_SECONDS: z.coerce.number().default(15),
  DEDUP_AI_MAX_TOKENS: z.coerce.number().default(260),
  DEDUP_AI_TEMPERATURE: z.coerce.number().default(0),
  DEDUP_AI_CONFIDENCE_THRESHOLD: z.coerce.number().default(0.72),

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
  OAUTH2_DPOP_ENABLED: z.string().default("false"),
  OAUTH2_ISSUER_URL: z.string().optional(),
  OAUTH2_AUDIENCE: z.string().optional(),
  OAUTH2_REQUIRED_SCOPES_CSV: z.string().default(""),
  OAUTH2_JWKS_URI: z.string().optional(),
  OAUTH2_JWKS_JSON: z.string().optional(),
  OAUTH2_BYPASS_PATHS_CSV: z.string().default("/health,/health/verbose"),
  OAUTH2_CLOCK_SKEW_SECONDS: z.coerce.number().default(90),
  OAUTH2_DPOP_MAX_IAT_AGE_SECONDS: z.coerce.number().default(120),
  OAUTH2_DPOP_REPLAY_TTL_SECONDS: z.coerce.number().default(300),

  NEWSLETTER_NOSQL_PATH: z.string().default("./.runtime/newsletter_documents.json"),
  DEDUP_ENGINE_NOSQL_PATH: z.string().default("./.runtime/dedup_engine.json"),
  CPO_PRICING_NOSQL_PATH: z.string().default("./.runtime/cpo_pricing_engine.json"),
  CPO_CATALOG_CSV_PATH: z.string().default("./data/cpo/epdk_licenses_2026-02-25.csv"),
  CPO_SCRAPER_ENABLEMENT_PATH: z.string().default("./config/cpo-scraper-enablement.json"),
  CPO_ENGINE_INSTANCE_ID: z.string().optional(),
  CPO_ENGINE_SHARD_COUNT: z.coerce.number().default(1),
  CPO_ENGINE_SHARD_INDEX: z.coerce.number().default(0),
  CPO_PIPELINE_LOCK_ENABLED: z.string().default("true"),
  CPO_PIPELINE_LOCK_TTL_MS: z.coerce.number().default(600000),
  CPO_PIPELINE_LOCK_NAME: z.string().default("cpo_pricing_pipeline_sources"),
  EVENT_OUTBOX_ENABLED: z.string().default("true"),
  EVENT_OUTBOX_STRICT: z.string().default("false"),
  EVENT_OUTBOX_MAX_ATTEMPTS: z.coerce.number().default(8),
  EVENT_OUTBOX_BATCH_SIZE: z.coerce.number().default(50),
  EVENT_OUTBOX_POLL_INTERVAL_MS: z.coerce.number().default(2000),
  EVENT_OUTBOX_RETRY_BASE_MS: z.coerce.number().default(2000),
  EVENT_OUTBOX_RETRY_MAX_MS: z.coerce.number().default(60000),
  EVENT_OUTBOX_CLAIM_TTL_MS: z.coerce.number().default(60000),
  EVENT_OUTBOX_DISPATCHER_ENABLED: z.string().default("true"),
  EVENT_BROKER_PROVIDER: z.enum(["kafka", "rabbitmq"]).default("kafka"),
  EVENT_BROKER_ROUTING_MODE: z.enum(["fixed", "policy"]).default("policy"),
  EVENT_BROKER_GUARDRAIL_MODE: z.enum(["warn", "strict"]).default("warn"),
  EVENT_BROKER_RABBITMQ_TOPICS_CSV: z.string().default(""),
  EVENT_BROKER_KAFKA_TOPICS_CSV: z.string().default(""),
  EVENT_GUARDRAIL_NOSQL_ONLY: z.string().default("true"),
  EVENTING_NOSQL_PATH: z.string().default("./.runtime/eventing_engine.json"),
  KAFKA_BROKERS_CSV: z.string().default("127.0.0.1:9092"),
  KAFKA_CLIENT_ID: z.string().default("daily-ev-news-agent-node"),
  KAFKA_TOPIC_PREFIX: z.string().default(""),
  RABBITMQ_URL: z.string().default("amqp://127.0.0.1:5672"),
  RABBITMQ_EXCHANGE: z.string().default("eventing.topic"),
  RABBITMQ_ROUTING_PREFIX: z.string().default(""),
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
const serveDashboardStatic = parseBooleanFlag(parsed.SERVE_DASHBOARD_STATIC, true);
const oauth2DpopEnabled = parseBooleanFlag(parsed.OAUTH2_DPOP_ENABLED, false);
const cpoPipelineLockEnabled = parseBooleanFlag(parsed.CPO_PIPELINE_LOCK_ENABLED, true);
const eventOutboxEnabled = parseBooleanFlag(parsed.EVENT_OUTBOX_ENABLED, true);
const eventOutboxStrict = parseBooleanFlag(parsed.EVENT_OUTBOX_STRICT, false);
const eventOutboxDispatcherEnabled = parseBooleanFlag(parsed.EVENT_OUTBOX_DISPATCHER_ENABLED, true);
const eventGuardrailNoSqlOnly = parseBooleanFlag(parsed.EVENT_GUARDRAIL_NOSQL_ONLY, true);

export const env = {
  ...parsed,
  LOG_LEVEL_RESOLVED: resolvedLogLevel,
  VERBOSE_LOGS: verboseLogs,
  CORS_ALLOWED_ORIGINS: parsed.CORS_ALLOWED_ORIGINS_CSV.split(",")
    .map((value) => value.trim())
    .filter(Boolean),
  SERVE_DASHBOARD_STATIC: serveDashboardStatic,
  SYSTEM_SECRETS_REQUIRE_INTERNAL_AUTH: secretsAuthEnabled,
  INTERNAL_AUTH_REQUIRE_PRIVATE_NETWORK: internalAuthRequirePrivateNetwork,
  OAUTH2_DPOP_ENABLED: oauth2DpopEnabled,
  OAUTH2_REQUIRED_SCOPES: parsed.OAUTH2_REQUIRED_SCOPES_CSV.split(",")
    .map((value) => value.trim())
    .filter(Boolean),
  OAUTH2_BYPASS_PATHS: parsed.OAUTH2_BYPASS_PATHS_CSV.split(",")
    .map((value) => value.trim())
    .filter(Boolean),
  CPO_PIPELINE_LOCK_ENABLED: cpoPipelineLockEnabled,
  EVENT_OUTBOX_ENABLED: eventOutboxEnabled,
  EVENT_OUTBOX_STRICT: eventOutboxStrict,
  EVENT_OUTBOX_DISPATCHER_ENABLED: eventOutboxDispatcherEnabled,
  EVENT_GUARDRAIL_NOSQL_ONLY: eventGuardrailNoSqlOnly,
  EVENT_BROKER_RABBITMQ_TOPICS: parsed.EVENT_BROKER_RABBITMQ_TOPICS_CSV.split(",")
    .map((value) => value.trim())
    .filter(Boolean),
  EVENT_BROKER_KAFKA_TOPICS: parsed.EVENT_BROKER_KAFKA_TOPICS_CSV.split(",")
    .map((value) => value.trim())
    .filter(Boolean),
  DAILY_ITEMS: Math.max(parsed.DAILY_ITEMS_MIN, Math.min(parsed.DAILY_ITEMS_DEFAULT, parsed.DAILY_ITEMS_MAX)),
  SUPPORTED_SCRAPE_LANGUAGES: parsed.SUPPORTED_SCRAPE_LANGUAGES_CSV.split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean),
};
