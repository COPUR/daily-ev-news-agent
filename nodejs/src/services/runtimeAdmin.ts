import fs from "node:fs";
import path from "node:path";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { env } from "../config/env.js";
import { RuntimeSecretModel } from "../infrastructure/mongodb/models.js";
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
  { key: "LLM_PROVIDER", type: "string", description: "Provider", choices: ["none", "openai", "ollama", "huggingface", "xai"] },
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
  { key: "SERPER_ENDPOINT", type: "string", description: "Serper endpoint" },
  { key: "INTERNAL_AUTH_USERNAME", type: "string", description: "Internal auth username for JWT lifecycle API" },
  { key: "INTERNAL_AUTH_TOKEN_TTL_SECONDS", type: "int", description: "Internal auth token TTL in seconds" },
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
  { key: "EVENT_BROKER_PROVIDER", type: "string", description: "Event broker provider", choices: ["kafka", "rabbitmq"] },
  { key: "EVENT_BROKER_ROUTING_MODE", type: "string", description: "Broker routing mode", choices: ["fixed", "policy"] },
  { key: "EVENT_BROKER_GUARDRAIL_MODE", type: "string", description: "Guardrail enforcement mode", choices: ["warn", "strict"] },
  { key: "EVENT_BROKER_RABBITMQ_TOPICS_CSV", type: "string", description: "CSV topic overrides that must route to RabbitMQ" },
  { key: "EVENT_BROKER_KAFKA_TOPICS_CSV", type: "string", description: "CSV topic overrides that must route to Kafka" },
  { key: "EVENT_GUARDRAIL_MONGODB_ONLY", type: "bool", description: "Guardrail: enforce MongoDB-only eventing persistence" },
  { key: "KAFKA_BROKERS_CSV", type: "string", description: "Kafka broker list (csv)" },
  { key: "KAFKA_CLIENT_ID", type: "string", description: "Kafka client id for outbox dispatcher publisher" },
  { key: "KAFKA_TOPIC_PREFIX", type: "string", description: "Optional topic prefix for Kafka publish routing" },
  { key: "RABBITMQ_URL", type: "string", description: "RabbitMQ connection URL" },
  { key: "RABBITMQ_EXCHANGE", type: "string", description: "RabbitMQ exchange for event publish" },
  { key: "RABBITMQ_ROUTING_PREFIX", type: "string", description: "Optional RabbitMQ routing key prefix" },
  { key: "SUPPORTED_SCRAPE_LANGUAGES_CSV", type: "string", description: "Supported scrape languages" },
];

const SECRET_KEYS = [
  "OPENAI_API_KEY",
  "HUGGINGFACE_API_KEY",
  "TWITTER_BEARER_TOKEN",
  "TWITTER_USER_ACCESS_TOKEN",
  "TWITTER_API_KEY",
  "TWITTER_API_SECRET",
  "TWITTER_ACCESS_TOKEN",
  "TWITTER_ACCESS_TOKEN_SECRET",
  "SERPER_API_KEY",
  "XAI_API_KEY",
  "INTERNAL_AUTH_PASSWORD",
  "INTERNAL_AUTH_PASSWORD_HASH",
  "INTERNAL_AUTH_JWT_SECRET",
] as const;

type SecretKey = (typeof SECRET_KEYS)[number];

const SECRET_KEY_SET = new Set<string>(SECRET_KEYS);
const SECRET_ENVELOPE_VERSION = "v1";
const SECRET_ALGORITHM = "aes-256-gcm";
const SECRET_IV_BYTES = 12;

let runtimeSecretsHydrated = false;

function asSecretKey(key: string): SecretKey {
  if (!SECRET_KEY_SET.has(key)) {
    throw new Error(`unsupported secret key: ${key}`);
  }
  return key as SecretKey;
}

function envPath() {
  return path.resolve(process.cwd(), ".env");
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

function resolveSecretMasterKey(required: true): Buffer;
function resolveSecretMasterKey(required: false): Buffer | null;
function resolveSecretMasterKey(required: boolean): Buffer | null {
  const raw = String(process.env.RUNTIME_SECRETS_MASTER_KEY ?? "").trim();
  if (!raw) {
    if (required) {
      throw new Error(
        "RUNTIME_SECRETS_MASTER_KEY is required for DB-backed secret storage. " +
          "Set it as an environment variable (not in .env files).",
      );
    }
    return null;
  }
  return createHash("sha256").update(raw).digest();
}

function encryptSecretValue(plainText: string, key: Buffer): string {
  const iv = randomBytes(SECRET_IV_BYTES);
  const cipher = createCipheriv(SECRET_ALGORITHM, key, iv);
  const encrypted = Buffer.concat([cipher.update(plainText, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return [
    SECRET_ENVELOPE_VERSION,
    iv.toString("base64url"),
    authTag.toString("base64url"),
    encrypted.toString("base64url"),
  ].join(".");
}

function decryptSecretValue(payload: string, key: Buffer): string {
  const [version, ivB64, authTagB64, encryptedB64] = String(payload || "").split(".");
  if (!version || !ivB64 || !authTagB64 || !encryptedB64 || version !== SECRET_ENVELOPE_VERSION) {
    throw new Error("invalid runtime secret envelope");
  }
  const iv = Buffer.from(ivB64, "base64url");
  const authTag = Buffer.from(authTagB64, "base64url");
  const encrypted = Buffer.from(encryptedB64, "base64url");
  const decipher = createDecipheriv(SECRET_ALGORITHM, key, iv);
  decipher.setAuthTag(authTag);
  const plain = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  return plain.toString("utf8");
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

export async function hydrateRuntimeSecretsFromDb(force = false) {
  if (runtimeSecretsHydrated && !force) {
    return { loaded: 0, failed: 0, skipped: true };
  }
  const rows = await RuntimeSecretModel.find({}).lean() as Array<Record<string, any>>;
  if (rows.length === 0) {
    runtimeSecretsHydrated = true;
    return { loaded: 0, failed: 0, skipped: false };
  }

  const key = resolveSecretMasterKey(false);
  if (!key) {
    logger.warn(
      { count: rows.length },
      "runtime_secrets_hydration_skipped_missing_master_key",
    );
    runtimeSecretsHydrated = true;
    return { loaded: 0, failed: rows.length, skipped: true };
  }

  let loaded = 0;
  let failed = 0;
  for (const row of rows) {
    const secretKey = String(row._id);
    if (!SECRET_KEY_SET.has(secretKey)) continue;
    try {
      const plainText = decryptSecretValue(row.encryptedValue, key);
      setRuntimeSecretValue(secretKey as SecretKey, plainText);
      loaded += 1;
    } catch (error) {
      failed += 1;
      logger.error(
        {
          key: secretKey,
          error: String(error instanceof Error ? error.message : error),
        },
        "runtime_secret_decrypt_failed",
      );
    }
  }
  runtimeSecretsHydrated = true;
  logger.info({ loaded, failed }, "runtime_secrets_hydrated");
  return { loaded, failed, skipped: false };
}

export async function getRuntimeSecretsReadiness() {
  const persistedSecretCount = await RuntimeSecretModel.countDocuments();
  return {
    persistedSecretCount,
    masterKeyConfigured: Boolean(resolveSecretMasterKey(false)),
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

  const configWritable = !["0", "false", "no", "off"].includes(
    String(process.env.RUNTIME_CONFIG_WRITABLE ?? "true").trim().toLowerCase(),
  );
  if (!configWritable) {
    throw new Error(
      "runtime configuration is deployment-managed; update the Kubernetes ConfigMap and roll out the workload",
    );
  }

  const normalized = coerce(spec, value);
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

  const masterKey = resolveSecretMasterKey(true);
  const encryptedValue = encryptSecretValue(normalized, masterKey);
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
