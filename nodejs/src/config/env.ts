import os from "node:os";
import path from "node:path";
import { config as loadEnv } from "dotenv";
import { z } from "zod";
import { resolveOllamaBaseUrl } from "./llmRuntime.js";
import { resolveRuntimeConfigFilePath } from "./runtimeConfigPath.js";
import { DEFAULT_EXPECTED_X_USERNAME, normalizeExpectedXUsername } from "./xAccount.js";

const runtimeConfigFilePath = resolveRuntimeConfigFilePath(process.env.RUNTIME_CONFIG_FILE);
if (process.env.SKIP_DOTENV_LOAD !== "true") {
  loadEnv({ path: runtimeConfigFilePath });
}

const blankEnvToUndefined = (value: unknown) =>
  typeof value === "string" && value.trim() === "" ? undefined : value;

const schema = z.object({
  APP_NAME: z.string().default("Daily EV News Agent (Node)"),
  APP_HOST: z.string().default("127.0.0.1"),
  APP_PORT: z.coerce.number().default(8000),
  HOST_PORT: z.coerce.number().int().min(1).max(65535).optional(),
  PUBLIC_BASE_URL: z.string().optional(),
  AUTH_MODE: z.enum(["legacy", "local-issuer", "oidc"]).default("local-issuer"),
  PUBLISHER_MODE: z.enum(["dry-run", "live"]).default("dry-run"),
  PUBLISHER_LIVE_ENABLED: z.string().default("false"),
  X_API_BASE_URL: z.string().default("https://api.x.com"),
  DEN_X_PUBLISHER_TEST_CAP_USD: z.coerce.number().min(0.01).max(100).default(0.5),
  DEN_X_PUBLISHER_TOTAL_CAP_USD: z.coerce.number().min(0.05).max(1000).default(2.8),
  DEN_X_PUBLISHER_CIRCUIT_BREAKER: z.string().default("true"),
  DEN_X_POLL_DURATION_HOURS: z.coerce.number().int().min(1).max(168).default(24),
  DEN_X_MEDIA_CHUNK_BYTES: z.coerce.number().int().min(65_536).max(5_242_880).default(4_194_304),
  DEN_X_MEDIA_STATUS_MAX_POLLS: z.coerce.number().int().min(1).max(60).default(20),
  DEN_X_PUBLISHER_MAX_HASHTAGS: z.coerce.number().int().min(0).max(10).default(2),
  DEN_X_PUBLISHER_MAX_EMOJI: z.coerce.number().int().min(0).max(10).default(1),
  DEN_EDITORIAL_ANONYMITY_FORBIDDEN_TERMS: z.string().default(""),
  PIPELINE_OPERATION_MAX_SOURCES: z.coerce.number().int().min(1).max(200).default(20),
  INTERNAL_METRICS_ENABLED: z.string().default("false"),
  INTERNAL_METRICS_HOST: z.string().default("127.0.0.1"),
  INTERNAL_METRICS_PORT: z.coerce.number().int().min(1024).max(65535).default(9090),
  APP_TRUST_PROXY_CIDRS_CSV: z.string().default(""),
  CORS_ALLOWED_ORIGINS_CSV: z.string().default("*"),
  SERVE_DASHBOARD_STATIC: z.string().default("true"),
  MONGODB_URI: z.string().default("mongodb://127.0.0.1:27017/daily_ev_news_agent?replicaSet=rs0"),
  MONGODB_REQUIRE_REPLICA_SET: z.string().default("true"),
  MONGODB_REQUIRE_HA: z.string().default("false"),
  MONGODB_AUTO_INDEX: z.string().default("false"),
  MONGODB_MAX_POOL_SIZE: z.coerce.number().int().min(2).max(500).default(50),
  MONGODB_MIN_POOL_SIZE: z.coerce.number().int().min(0).max(100).default(5),
  MONGODB_SERVER_SELECTION_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120000).default(10000),
  MONGODB_SOCKET_TIMEOUT_MS: z.coerce.number().int().min(1000).max(600000).default(120000),
  MONGODB_MAX_IDLE_TIME_MS: z.coerce.number().int().min(1000).max(600000).default(60000),
  MONGODB_TRANSACTION_MAX_COMMIT_TIME_MS: z.coerce.number().int().min(1000).max(120000).default(15000),
  MONGODB_OBSERVABILITY_POLL_INTERVAL_MS: z.coerce.number().int().min(10000).max(300000).default(30000),
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  LOG_LEVEL: z.string().default("verbose"),
  OTEL_COLLECTOR_PROFILE: z.preprocess(
    blankEnvToUndefined,
    z.enum(["disabled", "otel-collector-tempo"]).default("otel-collector-tempo"),
  ),
  OTEL_TRACE_BACKEND: z.preprocess(
    blankEnvToUndefined,
    z.enum(["none", "grafana-tempo"]).default("grafana-tempo"),
  ),
  OTEL_SERVICE_NAME: z.preprocess(blankEnvToUndefined, z.string().default("daily-ev-news-agent")),
  OTEL_EXPORTER_OTLP_ENDPOINT: z.string().default(""),
  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: z.string().default(""),
  OTEL_EXPORTER_OTLP_PROTOCOL: z.preprocess(
    blankEnvToUndefined,
    z.enum(["http/protobuf", "http/json"]).default("http/protobuf"),
  ),
  OTEL_TRACES_SAMPLER: z.preprocess(
    blankEnvToUndefined,
    z
      .enum([
        "always_on",
        "always_off",
        "traceidratio",
        "parentbased_always_on",
        "parentbased_always_off",
        "parentbased_traceidratio",
      ])
      .default("parentbased_traceidratio"),
  ),
  OTEL_TRACES_SAMPLER_ARG: z.preprocess(blankEnvToUndefined, z.coerce.number().min(0).max(1).default(0.25)),
  OTEL_PROPAGATORS: z.string().default("tracecontext,baggage"),
  OTEL_RESOURCE_ATTRIBUTES: z.string().default("service.namespace=daily-ev-news,deployment.environment.name=local"),
  OTEL_SDK_DISABLED: z.string().default("false"),
  RUNTIME_CONFIG_FILE: z.string().optional(),
  RUNTIME_CONFIG_WRITABLE: z.string().default("true"),
  RUNTIME_SECRETS_MASTER_KEY: z.string().optional(),

  USER_AGENT: z.string().default("DailyEVNewsAgentNode/1.0 (+local-first)"),
  REQUEST_TIMEOUT_SECONDS: z.coerce.number().int().min(1).max(120).default(25),
  REQUEST_RATE_LIMIT_SECONDS: z.coerce.number().default(1.5),
  JS_RENDER_MAX_REQUESTS: z.coerce.number().int().min(1).max(256).default(64),
  JS_RENDER_MAX_TOTAL_BYTES: z.coerce.number().int().min(1024).max(100_000_000).default(20_000_000),
  JS_RENDER_MAX_RESPONSE_BYTES: z.coerce.number().int().min(1024).max(10_000_000).default(5_000_000),
  JS_RENDER_MAX_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(4),

  INGEST_LOOKBACK_DAYS: z.coerce.number().default(3),
  INGEST_SOURCE_CONCURRENCY: z.coerce.number().int().min(1).max(12).default(4),
  NEWS_SOURCE_CATALOG_SYNC_ON_STARTUP: z.string().default("false"),
  NEWS_SOURCE_DISABLE_DUMMY_SOURCES: z.string().default("false"),
  NEWS_SOURCE_WORKER_ENABLED: z.string().default("false"),
  NEWS_SOURCE_WORKER_CRON: z.string().default("*/15 * * * *"),
  NEWS_SOURCE_WORKER_LOCK_ENABLED: z.string().default("true"),
  NEWS_SOURCE_WORKER_LOCK_TTL_MS: z.coerce.number().int().min(60_000).max(3_600_000).default(3_600_000),
  NEWS_SOURCE_WORKER_LOCK_NAME: z.string().min(3).max(180).regex(/^[a-zA-Z0-9:_\-/]+$/).default("news_source_worker"),
  SCRAPER_ADVISOR_ENABLED: z.string().default("false"),
  SCRAPER_ADVISOR_MIN_FAILURES: z.coerce.number().int().min(1).max(20).default(2),
  SCRAPER_ADVISOR_MAX_PER_RUN: z.coerce.number().int().min(0).max(10).default(2),
  SCRAPER_ADVISOR_TIMEOUT_SECONDS: z.coerce.number().int().min(5).max(120).default(60),
  INGESTION_FEED_FALLBACK_ENABLED: z.string().default("false"),
  SCRAPER_IMPROVEMENT_PROPOSALS_ENABLED: z.string().default("false"),
  SCRAPER_IMPROVEMENT_CONSUMER_ENABLED: z.string().default("false"),
  SCRAPER_IMPROVEMENT_TIMEOUT_SECONDS: z.coerce.number().int().min(5).max(120).default(60),
  SELF_OPTIMISATION_ENABLED: z.string().default("false"),

  ENRICH_MAX_PER_RUN: z.coerce.number().default(250),
  ENRICH_CONCURRENCY: z.coerce.number().default(6),
  NEWS_ANALYSIS_AI_ENABLED: z.string().default("false"),
  NEWS_ANALYSIS_AI_TIMEOUT_SECONDS: z.coerce.number().int().min(5).max(120).default(90),
  NEWS_ANALYSIS_AI_MAX_INPUT_CHARS: z.coerce.number().int().min(500).max(20000).default(6000),
  PIPELINE_STALE_RUN_MINUTES: z.coerce.number().default(15),

  EXTRACTION_MIN_CHARS: z.coerce.number().default(800),
  EXTRACTION_JS_RENDER_FALLBACK: z.coerce.boolean().default(true),

  DAILY_POST_HOUR_UTC: z.coerce.number().default(0),
  DAILY_POST_MINUTE_UTC: z.coerce.number().default(5),
  DAILY_ITEMS_MIN: z.coerce.number().default(3),
  DAILY_ITEMS_MAX: z.coerce.number().default(7),
  DAILY_ITEMS_DEFAULT: z.coerce.number().default(5),

  LLM_PROVIDER: z.enum(["none", "local", "openai", "ollama", "huggingface", "xai"]).default("ollama"),
  // Shadow mode is disabled by default. When enabled, the editorial task records
  // observations but cannot influence selection, drafting, approval, or publishing.
  AI_HARNESS_SHADOW_MODE: z.enum(["disabled", "observe"]).default("disabled"),
  AI_HARNESS_PROVIDER: z.enum(["local", "huggingface", "openai", "xai", "ollama"]).default("local"),
  AI_HARNESS_MODEL: z.string().optional(),
  AI_HARNESS_TIMEOUT_SECONDS: z.coerce.number().int().min(1).max(120).default(15),
  AI_HARNESS_SHADOW_MAX_ARTICLES: z.coerce.number().int().min(1).max(7).default(1),
  AI_HARNESS_CIRCUIT_FAILURE_THRESHOLD: z.coerce.number().int().min(1).max(10).default(3),
  AI_HARNESS_CIRCUIT_COOLDOWN_SECONDS: z.coerce.number().int().min(1).max(3600).default(300),
  DAILY_POST_LANGUAGE: z.enum(["en", "tr"]).default("en"),
  EDITORIAL_PERSONA: z.string().max(500).default("Concise, factual EV newsroom editor"),
  DAILY_POST_MAX_CHARACTERS: z.coerce.number().int().min(280).max(1200).default(1200),
  X_PREMIUM_POST_MAX_CHARACTERS: z.coerce.number().int().min(280).max(1200).default(1200),
  OPENAI_API_KEY: z.string().optional(),
  OPENAI_MODEL: z.string().default("gpt-4o-mini"),
  ANTHROPIC_API_KEY: z.string().optional(),
  ANTHROPIC_MODEL: z.string().default("claude-sonnet-5"),
  OLLAMA_BASE_URL: z.string().default("http://localhost:11434"),
  OLLAMA_MODEL: z.string().default("qwen3.8:latest"),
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
  LOCAL_LLM_MODEL: z.string().default("qwen3.8:latest"),
  LOCAL_LLM_API_KEY: z.string().optional(),
  // Values above the gateway wall-clock ceiling remain parseable for backward
  // compatibility, but the exported runtime value is clamped to 120 seconds.
  LOCAL_LLM_TIMEOUT_SECONDS: z.coerce.number().int().min(1).max(600).default(120),
  XAI_API_KEY: z.string().optional(),
  XAI_BASE_URL: z.string().default("https://api.x.ai/v1"),
  XAI_MODEL: z.string().default("grok-4-0709"),
  DEDUP_AI_PROVIDER: z.enum(["none", "local", "openai", "ollama"]).default("none"),
  DEDUP_AI_MODEL: z.string().optional(),
  DEDUP_AI_ENDPOINT_URL: z.string().optional(),
  DEDUP_AI_TIMEOUT_SECONDS: z.coerce.number().int().min(2).max(120).default(15),
  DEDUP_AI_MAX_TOKENS: z.coerce.number().default(260),
  DEDUP_AI_TEMPERATURE: z.coerce.number().default(0),
  DEDUP_AI_CONFIDENCE_THRESHOLD: z.coerce.number().default(0.72),
  DEDUP_AI_MAX_ADJUDICATIONS_PER_RUN: z.coerce.number().int().min(0).max(100).default(4),

  TWITTER_BEARER_TOKEN: z.string().optional(),
  TWITTER_USER_ACCESS_TOKEN: z.string().optional(),
  TWITTER_API_KEY: z.string().optional(),
  TWITTER_API_SECRET: z.string().optional(),
  TWITTER_ACCESS_TOKEN: z.string().optional(),
  TWITTER_ACCESS_TOKEN_SECRET: z.string().optional(),
  TWITTER_POST_HANDLE: z.string().optional(),
  EXPECTED_X_USERNAME: z.string().default(DEFAULT_EXPECTED_X_USERNAME),
  TWITTER_OAUTH2_CLIENT_ID: z.string().optional(),
  TWITTER_OAUTH2_CLIENT_SECRET: z.string().optional(),
  TWITTER_OAUTH2_REDIRECT_URI: z.string().optional(),
  TWITTER_OAUTH2_TOKEN_BUNDLE: z.string().optional(),

  SERPER_API_KEY: z.string().optional(),
  SERPER_ENDPOINT: z.string().default("https://google.serper.dev/search"),

  INTERNAL_AUTH_USERNAME: z.string().optional(),
  INTERNAL_AUTH_PASSWORD: z.string().optional(),
  INTERNAL_AUTH_PASSWORD_HASH: z.string().optional(),
  INTERNAL_AUTH_TEST_USERNAME: z.string().optional(),
  INTERNAL_AUTH_TEST_PASSWORD: z.string().optional(),
  INTERNAL_AUTH_TEST_PASSWORD_HASH: z.string().optional(),
  INTERNAL_AUTH_TEST_OWNER_USERNAME: z.string().optional(),
  INTERNAL_AUTH_TEST_OWNER_PASSWORD: z.string().optional(),
  INTERNAL_AUTH_TEST_OWNER_PASSWORD_HASH: z.string().optional(),
  INTERNAL_AUTH_JWT_SECRET: z.string().optional(),
  INTERNAL_AUTH_TOKEN_TTL_SECONDS: z.coerce.number().default(10_800),
  INTERNAL_AUTH_MAX_FAILED_ATTEMPTS: z.coerce.number().default(5),
  INTERNAL_AUTH_LOCKOUT_SECONDS: z.coerce.number().default(300),
  INTERNAL_AUTH_MIN_RESPONSE_MS: z.coerce.number().default(250),
  INTERNAL_AUTH_RATE_LIMIT_WINDOW_SECONDS: z.coerce.number().default(60),
  INTERNAL_AUTH_RATE_LIMIT_MAX_REQUESTS: z.coerce.number().default(20),
  INTERNAL_AUTH_RATE_LIMIT_BLOCK_SECONDS: z.coerce.number().default(300),
  INTERNAL_AUTH_REQUIRE_PRIVATE_NETWORK: z.string().default("true"),
  INTERNAL_AUTH_ISSUER: z.string().default("daily-ev-news-agent.internal"),
  INTERNAL_AUTH_AUDIENCE: z.string().default("internal-api"),
  INTERNAL_AUTH_PASSKEY_ENABLED: z.string().default("true"),
  INTERNAL_AUTH_PASSKEY_BOOTSTRAP_ENABLED: z.string().default("false"),
  INTERNAL_AUTH_PASSKEY_RP_NAME: z.string().default("Daily EV News Agent"),
  INTERNAL_AUTH_PASSKEY_ALLOWED_ORIGINS_CSV: z.string().optional(),
  INTERNAL_AUTH_PASSKEY_CHALLENGE_TTL_SECONDS: z.coerce.number().default(120),
  INTERNAL_AUTH_PASSKEY_RATE_LIMIT_WINDOW_SECONDS: z.coerce.number().int().min(10).max(3600).default(60),
  INTERNAL_AUTH_PASSKEY_RATE_LIMIT_MAX_REQUESTS: z.coerce.number().int().min(1).max(500).default(30),
  INTERNAL_AUTH_PASSKEY_RATE_LIMIT_BLOCK_SECONDS: z.coerce.number().int().min(10).max(86400).default(300),
  X_OAUTH_CALLBACK_RATE_LIMIT_WINDOW_SECONDS: z.coerce.number().int().min(10).max(3600).default(60),
  X_OAUTH_CALLBACK_RATE_LIMIT_MAX_REQUESTS: z.coerce.number().int().min(1).max(500).default(20),
  X_OAUTH_CALLBACK_RATE_LIMIT_BLOCK_SECONDS: z.coerce.number().int().min(10).max(86400).default(300),
  SYSTEM_SECRETS_REQUIRE_INTERNAL_AUTH: z.string().default("true"),
  OAUTH2_DPOP_ENABLED: z.string().default("false"),
  OAUTH2_PUBLIC_ORIGIN: z.string().optional(),
  OAUTH2_ISSUER_URL: z.string().optional(),
  OAUTH2_AUDIENCE: z.string().optional(),
  OAUTH2_REQUIRED_SCOPES_CSV: z.string().default(""),
  OAUTH2_NEWS_WRITE_SCOPE: z.string().default("news:write"),
  OAUTH2_SOURCES_MANAGE_SCOPE: z.string().default("sources:manage"),
  OAUTH2_CPO_MANAGE_SCOPE: z.string().default("cpo:manage"),
  OAUTH2_PIPELINE_OPERATE_SCOPE: z.string().default("pipeline:operate"),
  OAUTH2_CATALOG_MANAGE_SCOPE: z.string().default("catalog:manage"),
  OAUTH2_SCHEDULER_MANAGE_SCOPE: z.string().default("scheduler:manage"),
  OAUTH2_SYSTEM_OPERATIONS_SCOPE: z.string().default("system:operations"),
  OAUTH2_SYSTEM_CONFIG_SCOPE: z.string().default("system:config"),
  OAUTH2_SYSTEM_SECRETS_SCOPE: z.string().default("system:secrets"),
  OAUTH2_JWKS_URI: z.string().optional(),
  OAUTH2_JWKS_JSON: z.string().optional(),
  OAUTH2_BYPASS_PATHS_CSV: z.string().default("/health"),
  VAULT_STEPUP_FRESHNESS_SECONDS: z.coerce.number().int().min(30).max(300).default(300),
  DEN_VIDEO_VOICE_MODE: z.enum(["tts", "silent"]).default("tts"),
  MEDIA_WORK_ROOT: z.string().default(".runtime/media-pipeline"),
  OAUTH2_CLOCK_SKEW_SECONDS: z.coerce.number().default(90),
  OAUTH2_DPOP_MAX_IAT_AGE_SECONDS: z.coerce.number().default(120),
  OAUTH2_DPOP_REPLAY_TTL_SECONDS: z.coerce.number().default(300),
  // Legacy alias for OAUTH2_DPOP_REPLAY_MAX_PROOFS_PER_PRINCIPAL.
  OAUTH2_DPOP_REPLAY_CACHE_MAX_ENTRIES: z.coerce.number().int().min(1).max(100_000).optional(),
  OAUTH2_DPOP_REPLAY_MAX_PRINCIPALS: z.coerce.number().int().min(1).max(100_000).default(4_096),
  OAUTH2_DPOP_REPLAY_MAX_KEYS_PER_PRINCIPAL: z.coerce.number().int().min(1).max(128).default(8),
  OAUTH2_DPOP_REPLAY_MAX_PROOFS_PER_PRINCIPAL: z.coerce.number().int().min(1).max(100_000).default(256),
  EDITORIAL_MCP_MAX_ACTIVE_SESSIONS: z.coerce.number().int().min(1).max(10_000).default(100),
  EDITORIAL_MCP_MAX_SESSIONS_PER_PRINCIPAL: z.coerce.number().int().min(1).max(100).default(4),
  EDITORIAL_MCP_MAX_IN_FLIGHT_REQUESTS_PER_SESSION: z.coerce.number().int().min(1).max(128).default(8),
  EDITORIAL_MCP_MAX_IN_FLIGHT_REQUESTS_PER_PRINCIPAL: z.coerce.number().int().min(1).max(512).default(16),
  EDITORIAL_MCP_SESSION_IDLE_TTL_SECONDS: z.coerce.number().int().min(30).max(86_400).default(900),
  EDITORIAL_MCP_SESSION_ABSOLUTE_TTL_SECONDS: z.coerce.number().int().min(60).max(604_800).default(14_400),
  EDITORIAL_MCP_SESSION_CLEANUP_INTERVAL_SECONDS: z.coerce.number().int().min(5).max(3_600).default(30),
  EDITORIAL_MCP_INITIALIZE_RATE_LIMIT_WINDOW_SECONDS: z.coerce.number().int().min(10).max(3_600).default(60),
  EDITORIAL_MCP_INITIALIZE_RATE_LIMIT_MAX_REQUESTS: z.coerce.number().int().min(1).max(1_000).default(10),
  EDITORIAL_MCP_INITIALIZE_RATE_LIMIT_BLOCK_SECONDS: z.coerce.number().int().min(10).max(86_400).default(300),
  EDITORIAL_MCP_POST_INIT_RATE_LIMIT_WINDOW_SECONDS: z.coerce.number().int().min(10).max(3_600).default(60),
  EDITORIAL_MCP_POST_INIT_RATE_LIMIT_MAX_REQUESTS: z.coerce.number().int().min(1).max(10_000).default(120),
  EDITORIAL_MCP_POST_INIT_RATE_LIMIT_BLOCK_SECONDS: z.coerce.number().int().min(10).max(86_400).default(60),

  CPO_CATALOG_CSV_PATH: z.string().default("./data/cpo/epdk_licenses_current.csv"),
  EPDK_STATION_API_BASE_URL: z.string().url().default("https://sarjtr.epdk.gov.tr/sarjet/api"),
  EPDK_STATION_API_TIMEOUT_MS: z.coerce.number().int().min(1000).max(30000).default(10000),
  EPDK_STATION_METADATA_CACHE_TTL_MS: z.coerce.number().int().min(1000).max(3600000).default(300000),
  EPDK_STATION_TEST_CA_CERT_BASE64: z.string().max(100_000).optional(),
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
  PIPELINE_OPERATIONS_DISPATCHER_ENABLED: z.string().default("true"),
  PIPELINE_OPERATIONS_CONSUMER_ID: z.string().min(3).max(180).regex(/^[a-zA-Z0-9:._\-/]+$/).optional(),
  PIPELINE_OPERATIONS_POLL_INTERVAL_MS: z.coerce.number().int().min(100).max(60000).default(2000),
  PIPELINE_OPERATIONS_CLAIM_TTL_MS: z.coerce.number().int().min(1000).max(3600000).default(60000),
  PIPELINE_OPERATIONS_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(3),
  PIPELINE_OPERATIONS_RETRY_BASE_MS: z.coerce.number().int().min(100).max(60000).default(2000),
  PIPELINE_OPERATIONS_RETRY_MAX_MS: z.coerce.number().int().min(1000).max(3600000).default(60000),
  EVENT_BROKER_PROVIDER: z.enum(["kafka", "rabbitmq"]).default("kafka"),
  EVENT_BROKER_ROUTING_MODE: z.enum(["fixed", "policy"]).default("policy"),
  EVENT_BROKER_GUARDRAIL_MODE: z.enum(["warn", "strict"]).default("warn"),
  EVENT_BROKER_RABBITMQ_TOPICS_CSV: z.string().default(""),
  EVENT_BROKER_KAFKA_TOPICS_CSV: z.string().default(""),
  EVENT_GUARDRAIL_MONGODB_ONLY: z.string().default("true"),
  CATALOG_PROJECTION_DISPATCHER_ENABLED: z.string().default("false"),
  CATALOG_PROJECTION_BATCH_SIZE: z.coerce.number().default(25),
  CATALOG_PROJECTION_POLL_INTERVAL_MS: z.coerce.number().default(2000),
  CATALOG_PROJECTION_CLAIM_TTL_MS: z.coerce.number().default(60000),
  CATALOG_BROKER_DISPATCHER_ENABLED: z.string().default("false"),
  CATALOG_BROKER_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(100).default(8),
  CATALOG_BROKER_BATCH_SIZE: z.coerce.number().int().min(1).max(200).default(25),
  CATALOG_BROKER_POLL_INTERVAL_MS: z.coerce.number().int().min(250).max(60000).default(2000),
  CATALOG_BROKER_CLAIM_TTL_MS: z.coerce.number().int().min(10000).max(600000).default(60000),
  CATALOG_REDIS_URL: z.string().optional(),
  CATALOG_REDIS_SENTINEL_NODES_CSV: z.string().default(""),
  CATALOG_REDIS_SENTINEL_MASTER_NAME: z.string().min(1).max(128).regex(/^[A-Za-z0-9._-]+$/).default("catalogmaster"),
  CATALOG_REDIS_KEY_PREFIX: z.string().default("catalog:v1"),
  CATALOG_REDIS_CACHE_TTL_SECONDS: z.coerce.number().int().min(1).max(86400).default(300),
  CATALOG_REDIS_CONNECT_TIMEOUT_MS: z.coerce.number().int().min(250).max(10000).default(1000),
  CATALOG_ELASTICSEARCH_NODE: z.string().optional(),
  CATALOG_ELASTICSEARCH_INDEX: z.string().default("catalog-products-v1"),
  CATALOG_ADMIN_REQUIRE_INTERNAL_AUTH: z.string().default("true"),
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
const internalAuthPasskeyEnabled = parseBooleanFlag(parsed.INTERNAL_AUTH_PASSKEY_ENABLED, true);
const internalAuthPasskeyBootstrapEnabled = parseBooleanFlag(parsed.INTERNAL_AUTH_PASSKEY_BOOTSTRAP_ENABLED, false);
const serveDashboardStatic = parseBooleanFlag(parsed.SERVE_DASHBOARD_STATIC, true);
const internalMetricsEnabled = parseBooleanFlag(parsed.INTERNAL_METRICS_ENABLED, false);
const otelSdkDisabled = parseBooleanFlag(parsed.OTEL_SDK_DISABLED, false);
const runtimeConfigWritable = parseBooleanFlag(parsed.RUNTIME_CONFIG_WRITABLE, true);
const mongodbRequireReplicaSet = parseBooleanFlag(parsed.MONGODB_REQUIRE_REPLICA_SET, true);
const mongodbRequireHa = parseBooleanFlag(parsed.MONGODB_REQUIRE_HA, false);
const mongodbAutoIndex = parseBooleanFlag(parsed.MONGODB_AUTO_INDEX, false);
const oauth2DpopEnabled = parseBooleanFlag(parsed.OAUTH2_DPOP_ENABLED, false);
const cpoPipelineLockEnabled = parseBooleanFlag(parsed.CPO_PIPELINE_LOCK_ENABLED, true);
const eventOutboxEnabled = parseBooleanFlag(parsed.EVENT_OUTBOX_ENABLED, true);
const eventOutboxStrict = parseBooleanFlag(parsed.EVENT_OUTBOX_STRICT, false);
const eventOutboxDispatcherEnabled = parseBooleanFlag(parsed.EVENT_OUTBOX_DISPATCHER_ENABLED, true);
const pipelineOperationsDispatcherEnabled = parseBooleanFlag(parsed.PIPELINE_OPERATIONS_DISPATCHER_ENABLED, true);
const eventGuardrailMongoDbOnly = parseBooleanFlag(parsed.EVENT_GUARDRAIL_MONGODB_ONLY, true);
const catalogProjectionDispatcherEnabled = parseBooleanFlag(parsed.CATALOG_PROJECTION_DISPATCHER_ENABLED, false);
const catalogBrokerDispatcherEnabled = parseBooleanFlag(parsed.CATALOG_BROKER_DISPATCHER_ENABLED, false);
const catalogAdminRequireInternalAuth = parseBooleanFlag(parsed.CATALOG_ADMIN_REQUIRE_INTERNAL_AUTH, true);
const newsSourceCatalogSyncOnStartup = parseBooleanFlag(parsed.NEWS_SOURCE_CATALOG_SYNC_ON_STARTUP, false);
const newsSourceDisableDummySources = parseBooleanFlag(parsed.NEWS_SOURCE_DISABLE_DUMMY_SOURCES, false);
const newsSourceWorkerEnabled = parseBooleanFlag(parsed.NEWS_SOURCE_WORKER_ENABLED, false);
const newsSourceWorkerLockEnabled = parseBooleanFlag(parsed.NEWS_SOURCE_WORKER_LOCK_ENABLED, true);
const scraperAdvisorEnabled = parseBooleanFlag(parsed.SCRAPER_ADVISOR_ENABLED, false);
const ingestionFeedFallbackEnabled = parseBooleanFlag(parsed.INGESTION_FEED_FALLBACK_ENABLED, false);
const scraperImprovementProposalsEnabled = parseBooleanFlag(parsed.SCRAPER_IMPROVEMENT_PROPOSALS_ENABLED, false);
const scraperImprovementConsumerEnabled = parseBooleanFlag(parsed.SCRAPER_IMPROVEMENT_CONSUMER_ENABLED, false);
const selfOptimisationEnabled = parseBooleanFlag(parsed.SELF_OPTIMISATION_ENABLED, false);
const newsAnalysisAiEnabled = parseBooleanFlag(parsed.NEWS_ANALYSIS_AI_ENABLED, false);
const ollamaBaseUrl = resolveOllamaBaseUrl({
  provider: parsed.LLM_PROVIDER,
  ollamaBaseUrl: parsed.OLLAMA_BASE_URL,
  localLlmBaseUrl: parsed.LOCAL_LLM_BASE_URL,
});

const publisherLiveEnabled = parseBooleanFlag(parsed.PUBLISHER_LIVE_ENABLED, false);
const denXPublisherCircuitBreaker = parseBooleanFlag(parsed.DEN_X_PUBLISHER_CIRCUIT_BREAKER, true);
const resolvedHostPort = parsed.HOST_PORT ?? parsed.APP_PORT;
const resolvedPublicBaseUrl = String(parsed.PUBLIC_BASE_URL || `http://localhost:${resolvedHostPort}`) // 12f-allow: local PUBLIC_BASE_URL fallback from HOST_PORT
  .trim()
  .replace(/\/+$/, "");
const resolvedTwitterOAuth2RedirectUri = String(
  parsed.TWITTER_OAUTH2_REDIRECT_URI || `http://127.0.0.1:${resolvedHostPort}/oauth/x/callback`, // 12f-allow: local X OAuth loopback callback derived from HOST_PORT
).trim();
const resolvedPasskeyAllowedOriginsCsv = String(
  parsed.INTERNAL_AUTH_PASSKEY_ALLOWED_ORIGINS_CSV || resolvedPublicBaseUrl,
).trim();

export const env = {
  ...parsed,
  HOST_PORT: resolvedHostPort,
  PUBLIC_BASE_URL: resolvedPublicBaseUrl,
  TWITTER_OAUTH2_REDIRECT_URI: resolvedTwitterOAuth2RedirectUri,
  INTERNAL_AUTH_PASSKEY_ALLOWED_ORIGINS_CSV: resolvedPasskeyAllowedOriginsCsv,
  PUBLISHER_LIVE_ENABLED: publisherLiveEnabled,
  DEN_X_PUBLISHER_CIRCUIT_BREAKER: denXPublisherCircuitBreaker,
  EXPECTED_X_USERNAME: normalizeExpectedXUsername(parsed.EXPECTED_X_USERNAME),
  LOCAL_LLM_TIMEOUT_SECONDS: Math.min(parsed.LOCAL_LLM_TIMEOUT_SECONDS, 120),
  RUNTIME_CONFIG_FILE: runtimeConfigFilePath,
  RUNTIME_CONFIG_WRITABLE: runtimeConfigWritable,
  OLLAMA_BASE_URL: ollamaBaseUrl,
  LOG_LEVEL_RESOLVED: resolvedLogLevel,
  VERBOSE_LOGS: verboseLogs,
  CORS_ALLOWED_ORIGINS: parsed.CORS_ALLOWED_ORIGINS_CSV.split(",")
    .map((value) => value.trim())
    .filter(Boolean),
  APP_TRUST_PROXY_CIDRS: parsed.APP_TRUST_PROXY_CIDRS_CSV.split(",")
    .map((value) => value.trim())
    .filter(Boolean),
  SERVE_DASHBOARD_STATIC: serveDashboardStatic,
  INTERNAL_METRICS_ENABLED: internalMetricsEnabled,
  OTEL_SDK_DISABLED: otelSdkDisabled,
  MONGODB_REQUIRE_REPLICA_SET: mongodbRequireReplicaSet,
  MONGODB_REQUIRE_HA: mongodbRequireHa,
  MONGODB_AUTO_INDEX: mongodbAutoIndex,
  SYSTEM_SECRETS_REQUIRE_INTERNAL_AUTH: secretsAuthEnabled,
  INTERNAL_AUTH_REQUIRE_PRIVATE_NETWORK: internalAuthRequirePrivateNetwork,
  INTERNAL_AUTH_PASSKEY_ENABLED: internalAuthPasskeyEnabled,
  INTERNAL_AUTH_PASSKEY_BOOTSTRAP_ENABLED: internalAuthPasskeyBootstrapEnabled,
  INTERNAL_AUTH_PASSKEY_ALLOWED_ORIGINS: resolvedPasskeyAllowedOriginsCsv.split(",")
    .map((value) => value.trim().replace(/\/+$/, ""))
    .filter(Boolean),
  OAUTH2_DPOP_ENABLED: oauth2DpopEnabled,
  OAUTH2_REQUIRED_SCOPES: parsed.OAUTH2_REQUIRED_SCOPES_CSV.split(",")
    .map((value) => value.trim())
    .filter(Boolean),
  OAUTH2_BYPASS_PATHS: parsed.OAUTH2_BYPASS_PATHS_CSV.split(",")
    .map((value) => value.trim())
    .filter(Boolean),
  VAULT_STEPUP_FRESHNESS_SECONDS: parsed.VAULT_STEPUP_FRESHNESS_SECONDS,
  DEN_VIDEO_VOICE_MODE: parsed.DEN_VIDEO_VOICE_MODE,
  MEDIA_WORK_ROOT: parsed.MEDIA_WORK_ROOT.trim() || ".runtime/media-pipeline",
  CPO_PIPELINE_LOCK_ENABLED: cpoPipelineLockEnabled,
  EVENT_OUTBOX_ENABLED: eventOutboxEnabled,
  EVENT_OUTBOX_STRICT: eventOutboxStrict,
  EVENT_OUTBOX_DISPATCHER_ENABLED: eventOutboxDispatcherEnabled,
  PIPELINE_OPERATIONS_DISPATCHER_ENABLED: pipelineOperationsDispatcherEnabled,
  EVENT_GUARDRAIL_MONGODB_ONLY: eventGuardrailMongoDbOnly,
  CATALOG_PROJECTION_DISPATCHER_ENABLED: catalogProjectionDispatcherEnabled,
  CATALOG_BROKER_DISPATCHER_ENABLED: catalogBrokerDispatcherEnabled,
  CATALOG_ADMIN_REQUIRE_INTERNAL_AUTH: catalogAdminRequireInternalAuth,
  NEWS_SOURCE_CATALOG_SYNC_ON_STARTUP: newsSourceCatalogSyncOnStartup,
  NEWS_SOURCE_DISABLE_DUMMY_SOURCES: newsSourceDisableDummySources,
  NEWS_SOURCE_WORKER_ENABLED: newsSourceWorkerEnabled,
  NEWS_SOURCE_WORKER_LOCK_ENABLED: newsSourceWorkerLockEnabled,
  SCRAPER_ADVISOR_ENABLED: scraperAdvisorEnabled,
  INGESTION_FEED_FALLBACK_ENABLED: ingestionFeedFallbackEnabled,
  SCRAPER_IMPROVEMENT_PROPOSALS_ENABLED: scraperImprovementProposalsEnabled,
  SCRAPER_IMPROVEMENT_CONSUMER_ENABLED: scraperImprovementConsumerEnabled,
  SELF_OPTIMISATION_ENABLED: selfOptimisationEnabled,
  NEWS_ANALYSIS_AI_ENABLED: newsAnalysisAiEnabled,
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

/**
 * Media pipeline (Shorts) configuration. All media-pipeline variables live here, in the repo's single
 * config loader, with defaults and validation. MEDIA_WORKER_URL (COPUR/den-shorts-worker) is required
 * whenever a stage runs; it is resolved per call so DEN itself boots without the worker configured.
 */
export interface MediaPipelineConfig {
  workerUrl: string;
  workerTimeoutMs: number;
  apiHost: string;
  apiPort: number;
  workRoot: string;
}

const MEDIA_PIPELINE_DEFAULTS = {
  MEDIA_WORKER_TIMEOUT_MS: 120_000,
  MEDIA_PIPELINE_HOST: "127.0.0.1", // 12f-allow: dev-only loopback bind default, override with MEDIA_PIPELINE_HOST
  MEDIA_PIPELINE_PORT: 8010,
  MEDIA_PIPELINE_WORK: ".runtime/media-pipeline",
} as const;

function positiveInt(source: Record<string, string | undefined>, key: string, fallback: number, max: number): number {
  const raw = source[key];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new Error(`${key} must be an integer between 1 and ${max}`);
  }
  return value;
}

/** Work root needs no worker URL, so the router can resolve it at boot. */
export function resolveMediaPipelineWorkRoot(source: Record<string, string | undefined> = process.env): string {
  const workRoot = (source.MEDIA_PIPELINE_WORK ?? "").trim();
  if (workRoot) return workRoot;
  const cwd = process.cwd();
  if (cwd === "/app") {
    return path.join(os.tmpdir(), "den-media-pipeline");
  }
  return path.join(cwd, MEDIA_PIPELINE_DEFAULTS.MEDIA_PIPELINE_WORK);
}

export function loadMediaPipelineConfig(source: Record<string, string | undefined> = process.env): MediaPipelineConfig {
  const rawUrl = (source.MEDIA_WORKER_URL ?? "").trim();
  if (!rawUrl) {
    throw new Error("MEDIA_WORKER_URL is required (base URL of COPUR/den-shorts-worker)");
  }
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("MEDIA_WORKER_URL must be an http(s) URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("MEDIA_WORKER_URL must be an http(s) URL");
  }
  if (url.username || url.password) {
    throw new Error("MEDIA_WORKER_URL must not contain userinfo credentials");
  }
  return {
    workerUrl: rawUrl.replace(/\/+$/, ""),
    workerTimeoutMs: positiveInt(source, "MEDIA_WORKER_TIMEOUT_MS", MEDIA_PIPELINE_DEFAULTS.MEDIA_WORKER_TIMEOUT_MS, 3_600_000),
    apiHost: (source.MEDIA_PIPELINE_HOST ?? "").trim() || MEDIA_PIPELINE_DEFAULTS.MEDIA_PIPELINE_HOST,
    apiPort: positiveInt(source, "MEDIA_PIPELINE_PORT", MEDIA_PIPELINE_DEFAULTS.MEDIA_PIPELINE_PORT, 65_535),
    workRoot: resolveMediaPipelineWorkRoot(source),
  };
}
