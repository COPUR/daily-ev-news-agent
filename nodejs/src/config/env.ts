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
  LOCAL_LLM_MODEL: z.string().default("llama3.1:8b"),
  LOCAL_LLM_API_KEY: z.string().optional(),
  LOCAL_LLM_TIMEOUT_SECONDS: z.coerce.number().default(120),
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

  NEWSLETTER_NOSQL_PATH: z.string().default("./.runtime/newsletter_documents.json"),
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

export const env = {
  ...parsed,
  LOG_LEVEL_RESOLVED: resolvedLogLevel,
  VERBOSE_LOGS: verboseLogs,
  DAILY_ITEMS: Math.max(parsed.DAILY_ITEMS_MIN, Math.min(parsed.DAILY_ITEMS_DEFAULT, parsed.DAILY_ITEMS_MAX)),
  SUPPORTED_SCRAPE_LANGUAGES: parsed.SUPPORTED_SCRAPE_LANGUAGES_CSV.split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean),
};
