import { isIPv4 } from "node:net";
import { env as runtimeEnv } from "../../config/env.js";
import type { XPublisherConfig, XPublisherMode, XPublisherPricesUsd } from "./types.js";

const DEFAULT_PRICES_USD: XPublisherPricesUsd = {
  mediaInit: 0.005,
  mediaAppend: 0.005,
  mediaFinalize: 0.005,
  mediaStatus: 0.005,
  postCreate: 0.015,
  postWithUrl: 0.2,
  userRead: 0.01,
  ownPostRead: 0.001,
};

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === "::1" || host === "[::1]") return true;
  return isIPv4(host) && Number(host.split(".")[0]) === 127;
}

export function assertSafeXApiUrl(rawUrl: string): string {
  const normalized = String(rawUrl || "").trim().replace(/\/+$/, "");
  if (!normalized || /[\r\n\0]/.test(normalized)) {
    throw new Error("X_API_BASE_URL must be a clean non-empty URL");
  }
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new Error("X_API_BASE_URL is malformed");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("X_API_BASE_URL must not contain credentials, query params, or fragments");
  }
  const isLoopback = isLoopbackHost(parsed.hostname);
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
    throw new Error("X_API_BASE_URL must use https:// (or http:// loopback for tests only)");
  }
  return parsed.origin;
}

function parseBoolEnv(raw: unknown, fallback: boolean): boolean {
  if (typeof raw === "boolean") return raw;
  const val = String(raw ?? "").trim().toLowerCase();
  if (!val) return fallback;
  if (["1", "true", "yes", "on"].includes(val)) return true;
  if (["0", "false", "no", "off"].includes(val)) return false;
  return fallback;
}

function parseNumberEnv(raw: unknown, fallback: number, min: number, max: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max) return fallback;
  return n;
}

export function resolveXPublisherConfigFromEnv(
  envMap: Record<string, string | undefined> = runtimeEnv as unknown as Record<string, string | undefined>,
): XPublisherConfig {
  const rawMode = String(envMap.PUBLISHER_MODE ?? runtimeEnv.PUBLISHER_MODE ?? "dry-run")
    .trim()
    .toLowerCase();
  const mode: XPublisherMode = rawMode === "live" ? "live" : "dry-run";
  const publisherLiveEnabled = parseBoolEnv(
    envMap.PUBLISHER_LIVE_ENABLED,
    false,
  );
  const apiBaseUrl = assertSafeXApiUrl(
    String(envMap.X_API_BASE_URL ?? runtimeEnv.X_API_BASE_URL),
  );
  const pollHours = Math.round(
    parseNumberEnv(
      envMap.DEN_X_POLL_DURATION_HOURS,
      runtimeEnv.DEN_X_POLL_DURATION_HOURS,
      1,
      168,
    ),
  );
  const forbiddenCsv = String(
    envMap.DEN_EDITORIAL_ANONYMITY_FORBIDDEN_TERMS
      ?? runtimeEnv.DEN_EDITORIAL_ANONYMITY_FORBIDDEN_TERMS
      ?? "",
  );
  const forbiddenTerms = forbiddenCsv
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);

  return {
    mode,
    publisherLiveEnabled,
    apiBaseUrl,
    timeoutMs:
      parseNumberEnv(
        envMap.REQUEST_TIMEOUT_SECONDS,
        runtimeEnv.REQUEST_TIMEOUT_SECONDS,
        1,
        120,
      ) * 1000,
    expectedUsername: String(
      envMap.EXPECTED_X_USERNAME ?? runtimeEnv.EXPECTED_X_USERNAME,
    ).trim().toLowerCase(),
    maxMainChars: Math.round(
      parseNumberEnv(
        envMap.X_PREMIUM_POST_MAX_CHARACTERS,
        runtimeEnv.X_PREMIUM_POST_MAX_CHARACTERS,
        280,
        4000,
      ),
    ),
    maxHashtags: Math.round(
      parseNumberEnv(
        envMap.DEN_X_PUBLISHER_MAX_HASHTAGS,
        runtimeEnv.DEN_X_PUBLISHER_MAX_HASHTAGS,
        0,
        10,
      ),
    ),
    maxEmoji: Math.round(
      parseNumberEnv(
        envMap.DEN_X_PUBLISHER_MAX_EMOJI,
        runtimeEnv.DEN_X_PUBLISHER_MAX_EMOJI,
        0,
        10,
      ),
    ),
    pollDurationMinutes: pollHours * 60,
    chunkBytes: Math.round(
      parseNumberEnv(
        envMap.DEN_X_MEDIA_CHUNK_BYTES,
        runtimeEnv.DEN_X_MEDIA_CHUNK_BYTES,
        65_536,
        5_242_880,
      ),
    ),
    mediaPollMaxAttempts: Math.round(
      parseNumberEnv(
        envMap.DEN_X_MEDIA_STATUS_MAX_POLLS,
        runtimeEnv.DEN_X_MEDIA_STATUS_MAX_POLLS,
        1,
        60,
      ),
    ),
    forbiddenTerms,
    budget: {
      enabled: parseBoolEnv(
        envMap.DEN_X_PUBLISHER_CIRCUIT_BREAKER,
        runtimeEnv.DEN_X_PUBLISHER_CIRCUIT_BREAKER,
      ),
      testCapUsd: parseNumberEnv(
        envMap.DEN_X_PUBLISHER_TEST_CAP_USD,
        runtimeEnv.DEN_X_PUBLISHER_TEST_CAP_USD,
        0.01,
        100,
      ),
      totalCapUsd: parseNumberEnv(
        envMap.DEN_X_PUBLISHER_TOTAL_CAP_USD,
        runtimeEnv.DEN_X_PUBLISHER_TOTAL_CAP_USD,
        0.05,
        1000,
      ),
      pricesUsd: { ...DEFAULT_PRICES_USD },
    },
  };
}
