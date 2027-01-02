import fs from "node:fs";
import { env } from "../config/env.js";
import { RuntimeSecretModel } from "../infrastructure/mongodb/models.js";
import {
  decryptRuntimeSecret,
  encryptRuntimeSecret,
  resolveRuntimeSecretMasterKey,
} from "../infrastructure/security/runtimeSecretCrypto.js";
import { parseSelectedEmotions } from "./mediaPipeline/tone.js";
import { logger } from "../utils/logger.js";

type ConfigSpec = {
  key: string;
  type: "string" | "int" | "float" | "bool";
  description: string;
  choices?: string[];
};

const CONFIG_SPECS: ConfigSpec[] = [
  {
    key: "LOG_LEVEL",
    type: "string",
    description: "Application log level (use 'verbose' for debug-level request and DB query logs)",
    choices: ["trace", "verbose", "debug", "info", "warn", "error"],
  },
  { key: "REQUEST_TIMEOUT_SECONDS", type: "int", description: "HTTP request timeout seconds" },
  { key: "REQUEST_RATE_LIMIT_SECONDS", type: "float", description: "Polite request delay seconds" },
  { key: "INGEST_LOOKBACK_DAYS", type: "int", description: "Effective date window for ingestion (days back, date-only; today inclusive)" },
  { key: "INGEST_SOURCE_CONCURRENCY", type: "int", description: "Bounded RSS/scrape source worker concurrency" },
  { key: "NEWS_SOURCE_CATALOG_SYNC_ON_STARTUP", type: "bool", description: "Idempotently sync the built-in news source catalog at startup" },
  { key: "NEWS_SOURCE_DISABLE_DUMMY_SOURCES", type: "bool", description: "Disable dummy seed sources after catalog sync" },
  { key: "NEWS_SOURCE_WORKER_ENABLED", type: "bool", description: "Enable lease-guarded due-source polling scheduler" },
  { key: "NEWS_SOURCE_WORKER_CRON", type: "string", description: "UTC cron expression for due-source polling" },
  { key: "NEWS_SOURCE_WORKER_LOCK_ENABLED", type: "bool", description: "Use a MongoDB distributed lease for source worker cycles" },
  { key: "NEWS_SOURCE_WORKER_LOCK_TTL_MS", type: "int", description: "Source worker distributed lease TTL in milliseconds" },
  { key: "NEWS_SOURCE_WORKER_LOCK_NAME", type: "string", description: "Source worker distributed lease name" },
  { key: "SCRAPER_ADVISOR_ENABLED", type: "bool", description: "Enable tool-free advisory diagnostics for repeated scrape failures" },
  { key: "SCRAPER_ADVISOR_MIN_FAILURES", type: "int", description: "Consecutive scrape failures required before advisory diagnostics" },
  { key: "SCRAPER_ADVISOR_MAX_PER_RUN", type: "int", description: "Maximum advisory model calls per ingestion run" },
  { key: "SCRAPER_ADVISOR_TIMEOUT_SECONDS", type: "int", description: "Scraper advisor model timeout in seconds" },
  { key: "SCRAPER_IMPROVEMENT_PROPOSALS_ENABLED", type: "bool", description: "Allow tool-free Qwen scraper improvement proposal generation and audited human decisions" },
  { key: "SCRAPER_IMPROVEMENT_TIMEOUT_SECONDS", type: "int", description: "Scraper improvement proposal model timeout in seconds" },
  { key: "ENRICH_MAX_PER_RUN", type: "int", description: "Max articles enriched per pipeline run (full-text extraction)" },
  { key: "ENRICH_CONCURRENCY", type: "int", description: "Parallel article enrichment workers (per-host throttling still applies)" },
  { key: "EXTRACTION_MIN_CHARS", type: "int", description: "Min extracted chars; below this triggers optional JS-render fallback" },
  { key: "EXTRACTION_JS_RENDER_FALLBACK", type: "bool", description: "If true, retry extraction with JS-rendering when extraction is too short" },
  { key: "DAILY_POST_HOUR_UTC", type: "int", description: "Daily schedule hour UTC" },
  { key: "DAILY_POST_MINUTE_UTC", type: "int", description: "Daily schedule minute UTC" },
  { key: "DAILY_POST_LANGUAGE", type: "string", description: "Output language", choices: ["en", "tr"] },
  { key: "EDITORIAL_PERSONA", type: "string", description: "Editorial voice for generated daily posts" },
  { key: "DAILY_POST_MAX_CHARACTERS", type: "int", description: "Maximum characters for generated daily post content" },
  { key: "X_PREMIUM_POST_MAX_CHARACTERS", type: "int", description: "Maximum characters for approved Premium X posts" },
  { key: "LLM_PROVIDER", type: "string", description: "Provider", choices: ["none", "local", "openai", "ollama", "huggingface", "xai"] },
  { key: "AI_HARNESS_SHADOW_MODE", type: "string", description: "Editorial harness execution mode", choices: ["disabled", "observe"] },
  { key: "AI_HARNESS_PROVIDER", type: "string", description: "Editorial harness provider", choices: ["local", "huggingface", "openai", "xai", "ollama"] },
  { key: "AI_HARNESS_MODEL", type: "string", description: "Optional editorial harness model override" },
  { key: "AI_HARNESS_TIMEOUT_SECONDS", type: "int", description: "Editorial harness model timeout seconds" },
  { key: "AI_HARNESS_SHADOW_MAX_ARTICLES", type: "int", description: "Max selected articles observed by the editorial harness per pipeline run" },
  { key: "AI_HARNESS_CIRCUIT_FAILURE_THRESHOLD", type: "int", description: "Consecutive provider failures before editorial harness shadow work pauses" },
  { key: "AI_HARNESS_CIRCUIT_COOLDOWN_SECONDS", type: "int", description: "Editorial harness provider pause after the circuit opens" },
  { key: "OPENAI_MODEL", type: "string", description: "OpenAI model" },
  { key: "OLLAMA_BASE_URL", type: "string", description: "Ollama URL" },
  { key: "OLLAMA_MODEL", type: "string", description: "Ollama model" },
  { key: "HUGGINGFACE_MODEL_ID", type: "string", description: "Hugging Face model id" },
  {
    key: "HUGGINGFACE_ENDPOINT_URL",
    type: "string",
    description: "Optional Hugging Face inference endpoint URL (Inference Endpoint / TGI / vLLM). Needed for models not served by hf-inference.",
  },
  { key: "HUGGINGFACE_TEMPERATURE", type: "float", description: "Hugging Face generation temperature" },
  { key: "HUGGINGFACE_TOP_P", type: "float", description: "Hugging Face generation top_p" },
  { key: "HUGGINGFACE_TOP_K", type: "int", description: "Hugging Face generation top_k" },
  { key: "HUGGINGFACE_MIN_P", type: "float", description: "Hugging Face generation min_p" },
  { key: "XAI_MODEL", type: "string", description: "xAI model" },
  { key: "DEDUP_AI_PROVIDER", type: "string", description: "Dedup AI adjudicator provider", choices: ["none", "local", "openai", "ollama"] },
  { key: "DEDUP_AI_MODEL", type: "string", description: "Optional dedup AI adjudicator model override" },
  { key: "DEDUP_AI_ENDPOINT_URL", type: "string", description: "Optional dedup AI adjudicator endpoint override" },
  { key: "DEDUP_AI_TIMEOUT_SECONDS", type: "int", description: "Dedup AI adjudicator timeout in seconds" },
  { key: "DEDUP_AI_MAX_TOKENS", type: "int", description: "Dedup AI adjudicator max tokens" },
  { key: "DEDUP_AI_TEMPERATURE", type: "float", description: "Dedup AI adjudicator temperature" },
  { key: "DEDUP_AI_CONFIDENCE_THRESHOLD", type: "float", description: "Min AI confidence required to accept ambiguous duplicate match" },
  { key: "TWITTER_POST_HANDLE", type: "string", description: "X handle for post URLs" },
  { key: "TWITTER_OAUTH2_CLIENT_ID", type: "string", description: "X OAuth2 confidential-client ID" },
  { key: "TWITTER_OAUTH2_REDIRECT_URI", type: "string", description: "Exact X OAuth2 callback URI" },
  { key: "SERPER_ENDPOINT", type: "string", description: "Serper endpoint" },
  { key: "INTERNAL_AUTH_USERNAME", type: "string", description: "Internal auth username for JWT lifecycle API" },
  { key: "INTERNAL_AUTH_TOKEN_TTL_SECONDS", type: "int", description: "Absolute operator session TTL in seconds; defaults to 10800 (3 hours)" },
  { key: "INTERNAL_AUTH_MAX_FAILED_ATTEMPTS", type: "int", description: "Max failed auth attempts before temporary lockout" },
  { key: "INTERNAL_AUTH_LOCKOUT_SECONDS", type: "int", description: "Temporary lockout duration in seconds after max failed auth attempts" },
  { key: "INTERNAL_AUTH_MIN_RESPONSE_MS", type: "int", description: "Minimum response time for /authenticate to reduce timing attacks" },
  { key: "INTERNAL_AUTH_RATE_LIMIT_WINDOW_SECONDS", type: "int", description: "Rate-limit window in seconds for /authenticate requests per client IP" },
  { key: "INTERNAL_AUTH_RATE_LIMIT_MAX_REQUESTS", type: "int", description: "Max /authenticate requests allowed per client IP during the rate-limit window" },
  { key: "INTERNAL_AUTH_RATE_LIMIT_BLOCK_SECONDS", type: "int", description: "Temporary block duration in seconds after rate-limit is exceeded" },
  { key: "INTERNAL_AUTH_REQUIRE_PRIVATE_NETWORK", type: "bool", description: "If true, /authenticate only allows loopback/private-network client IPs" },
  { key: "INTERNAL_AUTH_ISSUER", type: "string", description: "JWT issuer claim for internal auth tokens" },
  { key: "INTERNAL_AUTH_AUDIENCE", type: "string", description: "JWT audience claim for internal auth tokens" },
  { key: "SYSTEM_SECRETS_REQUIRE_INTERNAL_AUTH", type: "bool", description: "Require Bearer auth for config/secrets endpoints" },
  { key: "CPO_ENGINE_INSTANCE_ID", type: "string", description: "Optional replica instance id for CPO worker-partition logs/coordination" },
  { key: "CPO_ENGINE_SHARD_COUNT", type: "int", description: "Total CPO worker partitions across running replicas (not MongoDB shards)" },
  { key: "CPO_ENGINE_SHARD_INDEX", type: "int", description: "Current replica CPO worker-partition index [0..count-1]" },
  { key: "CPO_PIPELINE_LOCK_ENABLED", type: "bool", description: "Enable distributed lease guard for CPO pipeline runs" },
  { key: "CPO_PIPELINE_LOCK_TTL_MS", type: "int", description: "Lease TTL in ms for CPO pipeline run coordination" },
  { key: "CPO_PIPELINE_LOCK_NAME", type: "string", description: "Distributed lease name base for CPO pipeline run coordination" },
  { key: "EVENT_OUTBOX_ENABLED", type: "bool", description: "Enable MongoDB event outbox writes for domain events" },
  { key: "EVENT_OUTBOX_STRICT", type: "bool", description: "Fail publisher flow when outbox enqueue fails" },
  { key: "EVENT_OUTBOX_MAX_ATTEMPTS", type: "int", description: "Max dispatch retry attempts before dead-letter status" },
  { key: "EVENT_OUTBOX_BATCH_SIZE", type: "int", description: "Outbox dispatcher claim batch size" },
  { key: "EVENT_OUTBOX_POLL_INTERVAL_MS", type: "int", description: "Outbox dispatcher poll interval in milliseconds" },
  { key: "EVENT_OUTBOX_RETRY_BASE_MS", type: "int", description: "Base retry delay for failed outbox dispatch" },
  { key: "EVENT_OUTBOX_RETRY_MAX_MS", type: "int", description: "Max retry delay cap for failed outbox dispatch" },
  { key: "EVENT_OUTBOX_CLAIM_TTL_MS", type: "int", description: "Claim TTL before processing outbox events are requeued" },
  { key: "EVENT_OUTBOX_DISPATCHER_ENABLED", type: "bool", description: "Enable MongoDB outbox dispatcher worker" },
  { key: "EVENT_ENVELOPE_VERSION_MODE", type: "string", description: "ADR-0001 event envelope version mode (overlap or strict)", choices: ["overlap", "strict"] },
  { key: "EVENT_ENVELOPE_DEPRECATION_SUNSET_AT", type: "string", description: "Scheduled ISO-8601 sunset timestamp for legacy ADR-0001 version overlap alias" },
  { key: "PIPELINE_OPERATIONS_DISPATCHER_ENABLED", type: "bool", description: "Enable the event-gated manual pipeline command dispatcher" },
  { key: "PIPELINE_OPERATIONS_CONSUMER_ID", type: "string", description: "Stable local pipeline operations dispatcher identity" },
  { key: "PIPELINE_OPERATIONS_POLL_INTERVAL_MS", type: "int", description: "Manual pipeline command dispatcher poll interval" },
  { key: "PIPELINE_OPERATIONS_CLAIM_TTL_MS", type: "int", description: "Manual pipeline command claim recovery TTL" },
  { key: "PIPELINE_OPERATIONS_MAX_ATTEMPTS", type: "int", description: "Maximum manual pipeline start attempts" },
  { key: "PIPELINE_OPERATIONS_RETRY_BASE_MS", type: "int", description: "Base delay for retrying a manual pipeline start" },
  { key: "PIPELINE_OPERATIONS_RETRY_MAX_MS", type: "int", description: "Maximum delay for retrying a manual pipeline start" },
  { key: "EVENT_BROKER_PROVIDER", type: "string", description: "Event broker provider", choices: ["kafka", "rabbitmq"] },
  { key: "EVENT_BROKER_ROUTING_MODE", type: "string", description: "Broker routing mode", choices: ["fixed", "policy"] },
  { key: "EVENT_BROKER_GUARDRAIL_MODE", type: "string", description: "Guardrail enforcement mode", choices: ["warn", "strict"] },
  { key: "EVENT_BROKER_RABBITMQ_TOPICS_CSV", type: "string", description: "CSV topic overrides that must route to RabbitMQ" },
  { key: "EVENT_BROKER_KAFKA_TOPICS_CSV", type: "string", description: "CSV topic overrides that must route to Kafka" },
  { key: "EVENT_GUARDRAIL_MONGODB_ONLY", type: "bool", description: "Guardrail: enforce MongoDB-only eventing persistence" },
  { key: "KAFKA_BROKERS_CSV", type: "string", description: "Kafka broker list (csv)" },
  { key: "KAFKA_CLIENT_ID", type: "string", description: "Kafka client id for outbox dispatcher publisher" },
  { key: "KAFKA_TOPIC_PREFIX", type: "string", description: "Optional topic prefix for Kafka publish routing" },
  { key: "RABBITMQ_EXCHANGE", type: "string", description: "RabbitMQ exchange for event publish" },
  { key: "RABBITMQ_ROUTING_PREFIX", type: "string", description: "Optional RabbitMQ routing key prefix" },
  { key: "SUPPORTED_SCRAPE_LANGUAGES_CSV", type: "string", description: "Supported scrape languages" },
  {
    key: "DEN_VIDEO_EDITORIAL__CONFIG__TONE__EMOTIONS_SELECTED",
    type: "string",
    description: "Comma-separated editorial tone emotions (heyecan, müjde, merak, güven, aciliyet, nötr)",
  },
  {
    key: "DEN_VIDEO_EDITORIAL__CONFIG__TONE__INTENSITY",
    type: "float",
    description: "Editorial tone intensity in [0, 1]",
  },
  {
    key: "DEN_VIDEO_EDITORIAL__CONFIG__TONE__FACTS_OVERRIDE_TONE",
    type: "bool",
    description: "Mandatory guardrail ensuring numbers and dates from sources override tone",
  },
  {
    key: "DEN_VIDEO_EDITORIAL__CONFIG__TONE__TTS_STYLE_HINT",
    type: "string",
    description: "Optional TTS style hint used when tts_voice.style_prefix=true",
  },
];

const SECRET_KEYS = [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "HUGGINGFACE_API_KEY",
  "TWITTER_BEARER_TOKEN",
  "TWITTER_USER_ACCESS_TOKEN",
  "TWITTER_API_KEY",
  "TWITTER_API_SECRET",
  "TWITTER_ACCESS_TOKEN",
  "TWITTER_ACCESS_TOKEN_SECRET",
  "TWITTER_OAUTH2_CLIENT_ID",
  "TWITTER_OAUTH2_CLIENT_SECRET",
  "TWITTER_OAUTH2_TOKEN_BUNDLE",
  "SERPER_API_KEY",
  "XAI_API_KEY",
  "INTERNAL_AUTH_PASSWORD",
  "INTERNAL_AUTH_PASSWORD_HASH",
  "INTERNAL_AUTH_JWT_SECRET",
  // AMQP URIs commonly embed userinfo. Treat the entire URI as a secret so a
  // system:config principal cannot retrieve broker credentials.
  "RABBITMQ_URL",
] as const;

type SecretKey = (typeof SECRET_KEYS)[number];

const SECRET_KEY_SET = new Set<string>(SECRET_KEYS);
let runtimeSecretsHydrated = false;

function asSecretKey(key: string): SecretKey {
  if (!SECRET_KEY_SET.has(key)) {
    throw new Error(`unsupported secret key: ${key}`);
  }
  return key as SecretKey;
}

function envPath() {
  return env.RUNTIME_CONFIG_FILE;
}

function ensureEnvFile() {
  const file = envPath();
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, "", "utf-8");
  }
  return file;
}

function loadEnvFileMap(): Map<string, string> {
  const file = envPath();
  if (!fs.existsSync(file)) return new Map<string, string>();
  const content = fs.readFileSync(file, "utf-8");
  const map = new Map<string, string>();
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || !trimmed.includes("=")) continue;
    const idx = trimmed.indexOf("=");
    const key = trimmed.slice(0, idx).trim();
    const value = trimmed.slice(idx + 1);
    map.set(key, value);
  }
  return map;
}

function persistEnvMap(map: Map<string, string>) {
  const lines = [...map.entries()].map(([key, value]) => `${key}=${value}`);
  fs.writeFileSync(ensureEnvFile(), lines.join("\n") + "\n", "utf-8");
}

function runtimeConfigWritable(): boolean {
  return !["0", "false", "no", "off"].includes(
    String(process.env.RUNTIME_CONFIG_WRITABLE ?? "true").trim().toLowerCase(),
  );
}

function coerce(spec: ConfigSpec, raw: string): string {
  const value = raw.trim();
  if (!value) {
    throw new Error("value cannot be empty");
  }
  if (spec.choices && !spec.choices.includes(value)) {
    throw new Error(`value must be one of: ${spec.choices.join(", ")}`);
  }
  if (spec.type === "int") {
    const parsed = Number.parseInt(value, 10);
    if (Number.isNaN(parsed)) throw new Error("invalid integer value");
    return String(parsed);
  }
  if (spec.type === "float") {
    const parsed = Number.parseFloat(value);
    if (Number.isNaN(parsed)) throw new Error("invalid float value");
    return String(parsed);
  }
  if (spec.type === "bool") {
    if (["true", "1", "yes", "on"].includes(value.toLowerCase())) return "true";
    if (["false", "0", "no", "off"].includes(value.toLowerCase())) return "false";
    throw new Error("invalid boolean value");
  }
  return value;
}

function currentValue(key: string, map: Map<string, string>) {
  if (Object.prototype.hasOwnProperty.call(process.env, key)) {
    return String(process.env[key] ?? "");
  }
  if (map.has(key)) {
    return String(map.get(key) ?? "");
  }
  return String((env as Record<string, unknown>)[key] ?? "");
}

function mask(value?: string | null) {
  if (!value) return null;
  if (value.length <= 6) return "*".repeat(value.length);
  return `${value.slice(0, 3)}***${value.slice(-2)}`;
}

function setRuntimeSecretValue(key: SecretKey, value: string | undefined) {
  if (!value) {
    delete process.env[key];
    (env as Record<string, unknown>)[key] = undefined;
    return;
  }
  process.env[key] = value;
  (env as Record<string, unknown>)[key] = value;
}

function stripSecretFromEnvFile(secretKey: SecretKey) {
  const map = loadEnvFileMap();
  if (!map.has(secretKey)) return;
  map.delete(secretKey);
  persistEnvMap(map);
}

/**
 * Older releases treated RABBITMQ_URL as ordinary runtime configuration even
 * though AMQP URIs commonly contain credentials. On startup, migrate only a
 * credential-bearing legacy file value into encrypted MongoDB storage. A
 * pre-existing encrypted value wins after successful decryption. Read-only
 * production files fail closed and require an operator-managed secret rollout.
 */
export async function migrateLegacyPlaintextRabbitMqSecret() {
  const map = loadEnvFileMap();
  const plainText = String(map.get("RABBITMQ_URL") || "").trim();
  if (!plainText) return { migrated: false, stripped: false };
  let parsed: URL;
  try {
    parsed = new URL(plainText);
  } catch {
    throw new Error("Legacy RABBITMQ_URL in runtime configuration is not a valid URL");
  }
  if (!(["amqp:", "amqps:"] as string[]).includes(parsed.protocol)) {
    throw new Error("Legacy RABBITMQ_URL must use amqp or amqps");
  }
  if (!parsed.username && !parsed.password) {
    return { migrated: false, stripped: false };
  }
  if (!runtimeConfigWritable()) {
    throw new Error(
      "Credential-bearing RABBITMQ_URL exists in a read-only runtime config; move it to the encrypted secret store before rollout",
    );
  }
  const masterKey = resolveRuntimeSecretMasterKey(true);
  const existing = await RuntimeSecretModel.findOne({ _id: "RABBITMQ_URL" }).lean() as Record<string, any> | null;
  if (existing) {
    const storedValue = decryptRuntimeSecret(existing.encryptedValue, masterKey);
    setRuntimeSecretValue("RABBITMQ_URL", storedValue);
    stripSecretFromEnvFile("RABBITMQ_URL");
    return { migrated: false, stripped: true };
  }
  const encryptedValue = encryptRuntimeSecret(plainText, masterKey);
  await RuntimeSecretModel.updateOne(
    { _id: "RABBITMQ_URL" },
    { $set: { encryptedValue, maskedPreview: mask(plainText) } },
    { upsert: true },
  );
  stripSecretFromEnvFile("RABBITMQ_URL");
  setRuntimeSecretValue("RABBITMQ_URL", plainText);
  return { migrated: true, stripped: true };
}

export async function hydrateRuntimeSecretsFromDb(force = false, options: { log?: boolean } = {}) {
  if (runtimeSecretsHydrated && !force) {
    return { loaded: 0, failed: 0, skipped: true };
  }
  const legacyRabbitMq = await migrateLegacyPlaintextRabbitMqSecret();
  if ((legacyRabbitMq.migrated || legacyRabbitMq.stripped) && options.log !== false) {
    logger.warn(legacyRabbitMq, "legacy_plaintext_rabbitmq_secret_migrated");
  }
  const rows = await RuntimeSecretModel.find({}).lean() as Array<Record<string, any>>;
  if (rows.length === 0) {
    runtimeSecretsHydrated = true;
    return { loaded: 0, failed: 0, skipped: false };
  }

  const key = resolveRuntimeSecretMasterKey(false);
  if (!key) {
    if (options.log !== false) {
      logger.warn(
        { count: rows.length },
        "runtime_secrets_hydration_skipped_missing_master_key",
      );
    }
    runtimeSecretsHydrated = true;
    return { loaded: 0, failed: rows.length, skipped: true };
  }

  let loaded = 0;
  let failed = 0;
  for (const row of rows) {
    const secretKey = String(row._id);
    if (!SECRET_KEY_SET.has(secretKey)) continue;
    try {
      const plainText = decryptRuntimeSecret(row.encryptedValue, key);
      setRuntimeSecretValue(secretKey as SecretKey, plainText);
      loaded += 1;
    } catch (error) {
      failed += 1;
      if (options.log !== false) {
        logger.error(
          {
            key: secretKey,
            error: String(error instanceof Error ? error.message : error),
          },
          "runtime_secret_decrypt_failed",
        );
      }
    }
  }
  runtimeSecretsHydrated = true;
  if (options.log !== false) logger.info({ loaded, failed }, "runtime_secrets_hydrated");
  return { loaded, failed, skipped: false };
}

export async function getRuntimeSecretsReadiness() {
  const persistedSecretCount = await RuntimeSecretModel.countDocuments();
  return {
    persistedSecretCount,
    masterKeyConfigured: Boolean(resolveRuntimeSecretMasterKey(false)),
  };
}

export function listConfig() {
  const map = loadEnvFileMap();
  return CONFIG_SPECS.map((spec) => ({
    key: spec.key,
    value: currentValue(spec.key, map),
    valueType: spec.type,
    description: spec.description,
    choices: spec.choices ?? null,
  }));
}

export function updateConfig(key: string, value: string) {
  const spec = CONFIG_SPECS.find((item) => item.key === key);
  if (!spec) throw new Error(`unsupported config key: ${key}`);

  if (!runtimeConfigWritable()) {
    throw new Error(
      "runtime configuration is deployment-managed; update the Kubernetes ConfigMap and roll out the workload",
    );
  }

  let normalized = coerce(spec, value);
  if (key === "DEN_VIDEO_EDITORIAL__CONFIG__TONE__EMOTIONS_SELECTED") {
    normalized = parseSelectedEmotions(normalized).join(",");
  } else if (key === "DEN_VIDEO_EDITORIAL__CONFIG__TONE__INTENSITY") {
    const parsedIntensity = Number(normalized);
    if (!Number.isFinite(parsedIntensity) || parsedIntensity < 0 || parsedIntensity > 1) {
      throw new Error("editorial.config.tone.intensity must be between 0 and 1");
    }
    normalized = String(Number(parsedIntensity.toFixed(2)));
  } else if (key === "DEN_VIDEO_EDITORIAL__CONFIG__TONE__FACTS_OVERRIDE_TONE" && normalized !== "true") {
    throw new Error("DEN_VIDEO_EDITORIAL__CONFIG__TONE__FACTS_OVERRIDE_TONE must remain true");
  } else if (key === "EVENT_ENVELOPE_DEPRECATION_SUNSET_AT") {
    const parsedSunsetMs = Date.parse(normalized);
    if (Number.isNaN(parsedSunsetMs)) {
      throw new Error("EVENT_ENVELOPE_DEPRECATION_SUNSET_AT must be a valid ISO-8601 timestamp");
    }
    normalized = new Date(parsedSunsetMs).toISOString();
  }
  const map = loadEnvFileMap();
  map.set(key, normalized);
  persistEnvMap(map);
  process.env[key] = normalized;
  (env as Record<string, unknown>)[key] = normalized;

  return {
    key,
    value: normalized,
    valueType: spec.type,
    description: spec.description,
    choices: spec.choices ?? null,
  };
}

export async function listSecrets() {
  const rows = await RuntimeSecretModel.find({ _id: { $in: [...SECRET_KEYS] } }).lean() as Array<Record<string, any>>;
  const byKey = new Map(rows.map((row) => [String(row._id), row]));

  return SECRET_KEYS.map((key) => {
    const row = byKey.get(key);
    if (row) {
      return {
        key,
        configured: true,
        maskedPreview: row.maskedPreview || null,
      };
    }
    const fallback = String(process.env[key] || (env as Record<string, unknown>)[key] || "");
    return {
      key,
      configured: Boolean(fallback),
      maskedPreview: mask(fallback),
    };
  });
}

export async function setSecret(key: string, value: string) {
  const secretKey = asSecretKey(key);
  const normalized = value.trim();
  if (!normalized) throw new Error("secret value cannot be empty");

  const masterKey = resolveRuntimeSecretMasterKey(true);
  const encryptedValue = encryptRuntimeSecret(normalized, masterKey);
  const maskedPreview = mask(normalized);

  await RuntimeSecretModel.updateOne({ _id: secretKey }, { $set: { encryptedValue, maskedPreview } }, { upsert: true });

  stripSecretFromEnvFile(secretKey);
  setRuntimeSecretValue(secretKey, normalized);
  return { key: secretKey, configured: true, maskedPreview };
}

export async function clearSecret(key: string) {
  const secretKey = asSecretKey(key);
  await RuntimeSecretModel.deleteOne({ _id: secretKey });
  stripSecretFromEnvFile(secretKey);
  setRuntimeSecretValue(secretKey, undefined);
  return { key: secretKey, configured: false, maskedPreview: null };
}
