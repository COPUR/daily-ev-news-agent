import axios, { type AxiosInstance } from "axios";
import https from "node:https";
import { z } from "zod";
import { publicOnlyLookup } from "./epdkNetworkPolicy.js";
import {
  brandSchema, citySchema, districtSchema, mobileStationResultDtoSchema, priceRangeSchema,
  mobileStationSearchFilterSchema, stationDtoSchema, stationResultDtoSchema, stationSchema, stationSearchFilterSchema,
} from "../../services/epdkStations/contracts.js";
import type { EpdkStationGateway, MobileStationSearchFilter, StationSearchFilter } from "../../services/epdkStations/types.js";

const OFFICIAL_HOST = "sarjtr.epdk.gov.tr";
const OFFICIAL_PATH = "/sarjet/api";
const MAX_RESPONSE_BYTES = 10_000_000;
const MAX_PATH_BYTES = 16_000;
const MAX_CACHE_ENTRIES = 512;

export class EpdkUpstreamSecurityError extends Error {
  readonly code = "epdk_upstream_security_policy";
}

function guardedBaseUrl(input: string, allowLocalhost: boolean): string {
  const url = new URL(input);
  const isLoopback = ["localhost", "127.0.0.1", "[::1]", "::1"].includes(url.hostname);
  const official = url.protocol === "https:"
    && url.hostname === OFFICIAL_HOST
    && (url.port === "" || url.port === "443")
    && url.pathname.replace(/\/$/, "") === OFFICIAL_PATH
    && url.search === ""
    && url.hash === "";
  const localTest = allowLocalhost
    && isLoopback
    && ["http:", "https:"].includes(url.protocol)
    && url.pathname.replace(/\/$/, "") === OFFICIAL_PATH
    && url.search === ""
    && url.hash === "";
  if ((!official && !localTest) || url.username || url.password) throw new Error("EPDK base URL must use the official HTTPS host or an explicitly enabled loopback test host");
  return url.toString().replace(/\/$/, "");
}
function compact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(compact);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined && item !== null).map(([key, item]) => [key, compact(item)]));
  return value;
}
function encoded(value: unknown): string {
  const result = encodeURIComponent(JSON.stringify(compact(value)));
  if (Buffer.byteLength(result, "utf8") > MAX_PATH_BYTES) throw new EpdkUpstreamSecurityError("EPDK filter exceeds the safe request-path limit");
  return result;
}
function safeEncodedSegment(value: string): string {
  if (!value || Buffer.byteLength(value, "utf8") > MAX_PATH_BYTES || /[\\/?#]/.test(value)) {
    throw new EpdkUpstreamSecurityError("EPDK path segment is invalid");
  }
  let decoded: string;
  try { decoded = decodeURIComponent(value); } catch { throw new EpdkUpstreamSecurityError("EPDK path segment has invalid percent encoding"); }
  if (/[\\/?#]/.test(decoded)) throw new EpdkUpstreamSecurityError("EPDK path segment contains a path delimiter");
  return value;
}
const istanbulDateFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: "Europe/Istanbul", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});
function formatIstanbulDate(value: Date): string {
  const parts = Object.fromEntries(istanbulDateFormatter.formatToParts(value).map(({ type, value: partValue }) => [type, partValue]));
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`;
}

export class EpdkStationHttpAdapter implements EpdkStationGateway {
  private readonly http: AxiosInstance;
  private readonly cache = new Map<string, { expiresAt: number; value: unknown }>();
  constructor(baseUrl: string, timeoutMs: number, private readonly metadataTtlMs = 300_000, options: { allowLocalhost?: boolean; testCaCertificate?: string | Buffer } = {}) {
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 30_000) throw new EpdkUpstreamSecurityError("EPDK timeout must be between 1 and 30 seconds");
    if (!Number.isInteger(metadataTtlMs) || metadataTtlMs < 1_000 || metadataTtlMs > 3_600_000) throw new EpdkUpstreamSecurityError("EPDK metadata cache TTL is outside the safe range");
    const guardedUrl = guardedBaseUrl(baseUrl, options.allowLocalhost === true);
    const parsedUrl = new URL(guardedUrl);
    const isLoopback = ["localhost", "127.0.0.1", "[::1]", "::1"].includes(parsedUrl.hostname);
    if (options.testCaCertificate && (!isLoopback || parsedUrl.protocol !== "https:")) {
      throw new Error("A test CA certificate may only be used with an HTTPS loopback host");
    }
    if (options.testCaCertificate && Buffer.byteLength(options.testCaCertificate) > 65_536) {
      throw new EpdkUpstreamSecurityError("EPDK test CA bundle exceeds 64 KiB");
    }
    const httpsAgent = parsedUrl.protocol === "https:" ? new https.Agent({
      ca: options.testCaCertificate,
      keepAlive: true,
      lookup: isLoopback ? undefined : publicOnlyLookup,
      maxSockets: 4,
      maxTotalSockets: 4,
      minVersion: "TLSv1.2",
      rejectUnauthorized: true,
    }) : undefined;
    this.http = axios.create({
      baseURL: guardedUrl,
      timeout: timeoutMs,
      maxBodyLength: MAX_RESPONSE_BYTES,
      maxContentLength: MAX_RESPONSE_BYTES,
      maxRedirects: 0,
      proxy: false,
      responseType: "text",
      // Keep the body opaque until content type and size policies have passed.
      transformResponse: [(body) => body],
      validateStatus: (status) => status >= 200 && status < 300,
      headers: { Accept: "application/json", "User-Agent": "DailyEVNewsAgent-EPDK/1.0" },
      // A private dummy CA is scoped to HTTPS loopback tests. Production keeps
      // Node's default public CA store and rejectUnauthorized=true behavior.
      httpsAgent,
    });
  }
  private async get<T>(path: string, schema: z.ZodType<T>): Promise<T> {
    if (!path.startsWith("/") || path.startsWith("//") || /[\\\r\n]/.test(path) || Buffer.byteLength(path, "utf8") > MAX_PATH_BYTES) {
      throw new EpdkUpstreamSecurityError("EPDK request path violates the outbound policy");
    }
    const response = await this.http.get(path);
    const contentType = String(response.headers["content-type"] ?? "").trim().toLowerCase();
    if (!/^application\/(?:[a-z0-9.+-]+\+)?json(?:\s*;|$)/.test(contentType)) {
      throw new EpdkUpstreamSecurityError("EPDK upstream returned a non-JSON content type");
    }
    if (typeof response.data !== "string") throw new EpdkUpstreamSecurityError("EPDK upstream returned an invalid response body");
    let body: unknown;
    try { body = JSON.parse(response.data); } catch { throw new EpdkUpstreamSecurityError("EPDK upstream returned malformed JSON"); }
    return schema.parse(body);
  }
  private async cached<T>(key: string, load: () => Promise<T>): Promise<T> {
    const hit = this.cache.get(key); if (hit && hit.expiresAt > Date.now()) return hit.value as T;
    const now = Date.now();
    for (const [existingKey, entry] of this.cache) if (entry.expiresAt <= now) this.cache.delete(existingKey);
    const value = await load();
    while (this.cache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = this.cache.keys().next().value as string | undefined;
      if (oldestKey == null) break;
      this.cache.delete(oldestKey);
    }
    this.cache.set(key, { value, expiresAt: now + this.metadataTtlMs }); return value;
  }
  listStations() { return this.get("/stations", z.array(stationDtoSchema).max(100_000)); }
  getStation(id: number, at: Date) {
    if (!Number.isInteger(id) || id <= 0 || !(at instanceof Date) || Number.isNaN(at.getTime())) throw new EpdkUpstreamSecurityError("EPDK station detail parameters are invalid");
    return this.get(`/stations/id/${id}/${encodeURIComponent(formatIstanbulDate(at))}`, stationSchema);
  }
  searchStations(filter: StationSearchFilter) { return this.get(`/stations/search/${encoded(stationSearchFilterSchema.parse(filter))}`, z.array(stationResultDtoSchema).max(100_000)); }
  searchMobileStations(filter: MobileStationSearchFilter) { return this.get(`/stationsmobile/search/${encoded(mobileStationSearchFilterSchema.parse(filter))}`, z.array(mobileStationResultDtoSchema).max(100_000)); }
  getMinMaxPrice(suffix = "") {
    const safeSuffix = suffix ? safeEncodedSegment(suffix) : "";
    return this.cached(`prices:${safeSuffix}`, () => this.get(`/stations/getMinMaxPrice/${safeSuffix}`, priceRangeSchema));
  }
  listBrands() { return this.cached("brands", () => this.get("/brands", z.array(brandSchema).max(5_000))); }
  listCities() { return this.cached("cities", () => this.get("/cities/list", z.array(citySchema).max(500))); }
  listDistricts(cityId: string) {
    const safeCityId = encodeURIComponent(safeEncodedSegment(cityId));
    return this.cached(`districts:${safeCityId}`, () => this.get(`/districts/list/id/${safeCityId}`, z.array(districtSchema).max(10_000)));
  }
}
