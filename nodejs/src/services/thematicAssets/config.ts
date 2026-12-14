import type { SafeThematicAssetsConfigSummary, ThematicAssetsConfig } from "./types.js";

const DEFAULT_WIKIMEDIA_API_URL = "https://commons.wikimedia.org/w/api.php";

export class ThematicAssetConfigError extends Error {
  readonly statusCode = 400;
  readonly code = "invalid_thematic_assets_config";

  constructor(message: string) {
    super(message);
    this.name = "ThematicAssetConfigError";
  }
}

export function redactAssetSecrets(input: string, secrets: string[]): string {
  let out = String(input || "");
  const uniqueSorted = [...new Set(secrets.map((s) => String(s || "").trim()).filter((t) => t.length >= 4))].sort(
    (a, b) => b.length - a.length,
  );
  for (const token of uniqueSorted) {
    out = out.split(token).join("[REDACTED]");
  }
  return out;
}

function parseBoundedInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
  key: string,
): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw.trim());
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new ThematicAssetConfigError(`${key} must be an integer between ${min} and ${max}`);
  }
  return n;
}

function parseHttpUrlWithoutCredentials(raw: string | undefined, fallback: string, key: string): string {
  const value = String(raw ?? "").trim();
  if (!value) return fallback;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new ThematicAssetConfigError(`${key} must be a valid http(s) URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ThematicAssetConfigError(`${key} must use http or https`);
  }
  if (parsed.username || parsed.password) {
    throw new ThematicAssetConfigError(`${key} must not embed credentials in URL`);
  }
  return parsed.toString().replace(/\/+$/, "");
}

function validateBucketName(raw: string | undefined): string {
  const bucket = String(raw ?? "den-thematic-assets").trim() || "den-thematic-assets";
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) {
    throw new ThematicAssetConfigError("DEN_ASSETS_S3_BUCKET must be a valid lowercase S3 bucket name");
  }
  return bucket;
}

export function resolveThematicAssetsConfigFromEnv(
  source: Record<string, string | undefined> = process.env,
): ThematicAssetsConfig {
  const s3Endpoint = parseHttpUrlWithoutCredentials(
    source.DEN_ASSETS_S3_ENDPOINT,
    "",
    "DEN_ASSETS_S3_ENDPOINT",
  );
  const s3Bucket = validateBucketName(source.DEN_ASSETS_S3_BUCKET);
  const s3Region = String(source.DEN_ASSETS_S3_REGION ?? "us-east-1").trim() || "us-east-1";
  const s3AccessKey = String(source.DEN_ASSETS_S3_ACCESS_KEY ?? "").trim();
  const s3SecretKey = String(source.DEN_ASSETS_S3_SECRET_KEY ?? "").trim();

  const wikimediaApiUrl = parseHttpUrlWithoutCredentials(
    source.DEN_ASSETS_WIKIMEDIA_API_URL,
    DEFAULT_WIKIMEDIA_API_URL,
    "DEN_ASSETS_WIKIMEDIA_API_URL",
  );
  const userAgent =
    String(source.DEN_ASSETS_USER_AGENT ?? source.USER_AGENT ?? "DailyEVNewsAgentNode/1.0").trim()
    || "DailyEVNewsAgentNode/1.0";

  const rateLimitMaxPerMin = parseBoundedInt(
    source.DEN_ASSETS_RATE_LIMIT_MAX_PER_MIN,
    30,
    1,
    120,
    "DEN_ASSETS_RATE_LIMIT_MAX_PER_MIN",
  );
  const rateLimitMinDelayMs = parseBoundedInt(
    source.DEN_ASSETS_RATE_LIMIT_MIN_DELAY_MS,
    1_000,
    0,
    60_000,
    "DEN_ASSETS_RATE_LIMIT_MIN_DELAY_MS",
  );
  const httpMaxRetries = parseBoundedInt(
    source.DEN_ASSETS_HTTP_MAX_RETRIES,
    3,
    0,
    10,
    "DEN_ASSETS_HTTP_MAX_RETRIES",
  );
  const baseBackoffMs = parseBoundedInt(
    source.DEN_ASSETS_BASE_BACKOFF_MS,
    1_000,
    100,
    30_000,
    "DEN_ASSETS_BASE_BACKOFF_MS",
  );
  const maxBackoffMs = parseBoundedInt(
    source.DEN_ASSETS_MAX_BACKOFF_MS,
    30_000,
    1_000,
    120_000,
    "DEN_ASSETS_MAX_BACKOFF_MS",
  );

  const titleBlocklist = String(source.DEN_ASSETS_TITLE_BLOCKLIST_CSV ?? "")
    .split(",")
    .map((term) => term.trim())
    .filter(Boolean);

  const pexelsApiKey = String(source.DEN_ASSETS_PEXELS_API_KEY ?? "").trim();
  const pixabayApiKey = String(source.DEN_ASSETS_PIXABAY_API_KEY ?? "").trim();
  const unsplashAccessKey = String(source.DEN_ASSETS_UNSPLASH_ACCESS_KEY ?? "").trim();

  const enabledStockProviders = ["wikimedia"];
  if (pexelsApiKey) enabledStockProviders.push("pexels");
  if (pixabayApiKey) enabledStockProviders.push("pixabay");
  if (unsplashAccessKey) enabledStockProviders.push("unsplash");

  return {
    s3Endpoint,
    s3Bucket,
    s3Region,
    s3AccessKey,
    s3SecretKey,
    wikimediaApiUrl,
    userAgent,
    rateLimitMaxPerMin,
    rateLimitMinDelayMs,
    httpMaxRetries,
    baseBackoffMs,
    maxBackoffMs,
    titleBlocklist,
    pexelsApiKey,
    pixabayApiKey,
    unsplashAccessKey,
    enabledStockProviders,
    toSafeSummary(): SafeThematicAssetsConfigSummary {
      return {
        s3EndpointConfigured: Boolean(s3Endpoint),
        s3Bucket,
        s3Region,
        s3CredentialsConfigured: Boolean(s3AccessKey && s3SecretKey),
        rateLimitMaxPerMin,
        rateLimitMinDelayMs,
        httpMaxRetries,
        titleBlocklist: [...titleBlocklist],
        enabledStockProviders: [...enabledStockProviders],
      };
    },
  };
}
