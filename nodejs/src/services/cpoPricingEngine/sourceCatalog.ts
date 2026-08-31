import fs from "node:fs";
import path from "node:path";
import { env } from "../../config/env.js";
import { logger } from "../../utils/logger.js";
import type { CpoPriceSourceType } from "../cpoPricing/types.js";
import type { CpoSourceConfigSeedItem } from "./types.js";

type EnablementOverride = {
  cpoName?: string;
  legalNameShort?: string | null;
  sourceType?: CpoPriceSourceType;
  targetUrlHint?: string | null;
  scraperKey?: string;
  enabled?: boolean;
  priority?: number;
};

type EnablementConfig = {
  defaultEnabled: boolean;
  enabledSet: Set<string>;
  disabledSet: Set<string>;
  keyAliases: Map<string, string>;
  overrides: Map<string, EnablementOverride>;
};

export type CpoSourceCatalogOptions = {
  catalogCsvPath?: string;
  enablementPath?: string;
  supportedReviewerKeys?: string[];
};

type SourceCatalogCache = {
  signature: string;
  seeds: CpoSourceConfigSeedItem[];
};

let sourceCatalogCache: SourceCatalogCache | null = null;

function normalizeText(raw: string): string {
  return String(raw || "")
    .replace(/\s+/g, " ")
    .trim();
}

function parseBoolean(raw: unknown, fallback: boolean): boolean {
  const value = String(raw ?? "").trim().toLowerCase();
  if (!value) return fallback;
  if (["1", "true", "yes", "on"].includes(value)) return true;
  if (["0", "false", "no", "off"].includes(value)) return false;
  return fallback;
}

function shortenLegalName(raw: string): string | null {
  const text = normalizeText(raw);
  if (!text) return null;
  if (text.length <= 72) return text;
  const words = text.split(" ").filter(Boolean);
  if (!words.length) return null;
  const limited = words.slice(0, 7).join(" ");
  if (!limited) return null;
  return limited.length <= 72 ? limited : `${limited.slice(0, 72).trim()}...`;
}

function normalizeTurkish(text: string): string {
  return String(text || "")
    .replace(/İ/g, "I")
    .replace(/İ/g, "I")
    .replace(/ı/g, "i")
    .replace(/Ş/g, "S")
    .replace(/ş/g, "s")
    .replace(/Ğ/g, "G")
    .replace(/ğ/g, "g")
    .replace(/Ü/g, "U")
    .replace(/ü/g, "u")
    .replace(/Ö/g, "O")
    .replace(/ö/g, "o")
    .replace(/Ç/g, "C")
    .replace(/ç/g, "c");
}

function toCompactKey(raw: string): string {
  const normalized = normalizeTurkish(raw)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "");
  return normalized.trim();
}

function toHeaderKey(raw: string): string {
  return toCompactKey(raw);
}

function parseCsvRows(csvRaw: string): string[][] {
  const rows: string[][] = [];
  let currentRow: string[] = [];
  let current = "";
  let inQuotes = false;
  const text = String(csvRaw || "").replace(/^\uFEFF/, "");

  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (char === "\"") {
      const next = text[i + 1];
      if (inQuotes && next === "\"") {
        current += "\"";
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }

    if (char === "," && !inQuotes) {
      currentRow.push(current);
      current = "";
      continue;
    }

    if ((char === "\n" || char === "\r") && !inQuotes) {
      if (char === "\r" && text[i + 1] === "\n") {
        i += 1;
      }
      currentRow.push(current);
      if (currentRow.some((item) => normalizeText(item).length > 0)) {
        rows.push(currentRow);
      }
      currentRow = [];
      current = "";
      continue;
    }

    current += char;
  }

  if (current.length > 0 || currentRow.length > 0) {
    currentRow.push(current);
    if (currentRow.some((item) => normalizeText(item).length > 0)) {
      rows.push(currentRow);
    }
  }

  return rows;
}

function splitBrands(raw: string): string[] {
  const text = normalizeText(raw);
  if (!text) return [];
  const values = text
    .split(",")
    .map((item) => normalizeText(item))
    .filter(Boolean);
  return [...new Set(values)];
}

function isActiveLicenseStatus(raw: string): boolean {
  const status = normalizeTurkish(normalizeText(raw)).toLowerCase();
  return status === "yururlukte" || status === "onaylandi";
}

function safeStatMtimeMs(filePath: string): string {
  try {
    return String(fs.statSync(filePath).mtimeMs);
  } catch {
    return "missing";
  }
}

function normalizeSourceType(raw: unknown, fallback: CpoPriceSourceType): CpoPriceSourceType {
  return String(raw || "").trim().toLowerCase() === "aggregator" ? "aggregator" : fallback;
}

function normalizeEnablementOverride(raw: unknown): EnablementOverride {
  if (!raw || typeof raw !== "object") return {};
  const source = raw as Record<string, unknown>;
  const output: EnablementOverride = {};
  if (source.cpoName !== undefined) output.cpoName = normalizeText(String(source.cpoName));
  if (source.legalNameShort !== undefined) {
    output.legalNameShort = shortenLegalName(String(source.legalNameShort || ""));
  }
  if (source.sourceType !== undefined) output.sourceType = normalizeSourceType(source.sourceType, "official");
  if (source.targetUrlHint !== undefined) {
    const value = normalizeText(String(source.targetUrlHint || ""));
    output.targetUrlHint = value || null;
  }
  if (source.scraperKey !== undefined) output.scraperKey = toCompactKey(String(source.scraperKey || ""));
  if (source.enabled !== undefined) output.enabled = Boolean(source.enabled);
  if (source.priority !== undefined) {
    const priority = Number(source.priority);
    if (Number.isFinite(priority)) {
      output.priority = Math.max(0, Math.floor(priority));
    }
  }
  return output;
}

function readEnablementConfig(enablementPath: string): EnablementConfig {
  const fallbackEnabled = new Set<string>();
  const fallback: EnablementConfig = {
    defaultEnabled: false,
    enabledSet: fallbackEnabled,
    disabledSet: new Set<string>(),
    keyAliases: new Map<string, string>(),
    overrides: new Map<string, EnablementOverride>(),
  };

  if (!fs.existsSync(enablementPath)) {
    logger.warn({ enablementPath }, "cpo_enablement_file_missing");
    return fallback;
  }

  try {
    const raw = fs.readFileSync(enablementPath, "utf-8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const enabledSet = new Set<string>(
      Array.isArray(parsed.enabledCpoKeys)
        ? parsed.enabledCpoKeys.map((item) => toCompactKey(String(item || ""))).filter(Boolean)
        : [...fallbackEnabled],
    );
    const disabledSet = new Set<string>(
      Array.isArray(parsed.disabledCpoKeys)
        ? parsed.disabledCpoKeys.map((item) => toCompactKey(String(item || ""))).filter(Boolean)
        : [],
    );

    const keyAliases = new Map<string, string>();
    if (parsed.keyAliases && typeof parsed.keyAliases === "object") {
      for (const [key, value] of Object.entries(parsed.keyAliases as Record<string, unknown>)) {
        const alias = toCompactKey(key);
        const target = toCompactKey(String(value || ""));
        if (!alias || !target) continue;
        keyAliases.set(alias, target);
      }
    }

    const overrides = new Map<string, EnablementOverride>();
    if (parsed.overrides && typeof parsed.overrides === "object") {
      for (const [key, value] of Object.entries(parsed.overrides as Record<string, unknown>)) {
        const normalizedKey = toCompactKey(key);
        if (!normalizedKey) continue;
        overrides.set(normalizedKey, normalizeEnablementOverride(value));
      }
    }

    return {
      defaultEnabled: parseBoolean(parsed.defaultEnabled, false),
      enabledSet,
      disabledSet,
      keyAliases,
      overrides,
    };
  } catch {
    logger.warn({ enablementPath }, "cpo_enablement_file_parse_failed");
    return fallback;
  }
}

function resolveAlias(key: string, aliases: Map<string, string>): string {
  const normalized = toCompactKey(key);
  if (!normalized) return "";
  const seen = new Set<string>();
  let current = normalized;
  while (aliases.has(current) && !seen.has(current)) {
    seen.add(current);
    current = toCompactKey(aliases.get(current) || current);
  }
  return current;
}

function buildSeedsFromCsv(
  catalogCsvPath: string,
  supportedReviewerKeys: string[],
  enablement: EnablementConfig,
): CpoSourceConfigSeedItem[] {
  if (!fs.existsSync(catalogCsvPath)) {
    logger.warn({ catalogCsvPath }, "cpo_catalog_csv_missing");
    return [];
  }

  const raw = fs.readFileSync(catalogCsvPath, "utf-8");
  const rows = parseCsvRows(raw);
  if (rows.length === 0) return [];

  const header = rows[0];
  const headerMap = new Map<string, number>();
  for (let i = 0; i < header.length; i += 1) {
    const key = toHeaderKey(header[i]);
    if (key) headerMap.set(key, i);
  }

  const licenseStatusIndex = headerMap.get("lisansdurumu");
  const licenseNumberIndex = headerMap.get("lisansno");
  const legalNameIndex = headerMap.get("unvan");
  const brandsIndex = headerMap.get("tescillimarkalar");

  const supportedSet = new Set(supportedReviewerKeys.map((item) => resolveAlias(item, enablement.keyAliases)));
  const seedMap = new Map<string, CpoSourceConfigSeedItem>();
  const licenseAuthorityByKey = new Map<string, string>();
  const seenLicenseNumbers = new Set<string>();
  let priorityCounter = 1;

  for (let rowIndex = 1; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex];
    const licenseStatus = normalizeText(String(row[licenseStatusIndex ?? -1] || ""));
    const licenseNumber = normalizeText(String(row[licenseNumberIndex ?? -1] || ""));
    if (!isActiveLicenseStatus(licenseStatus) || !licenseNumber || seenLicenseNumbers.has(licenseNumber)) {
      continue;
    }
    seenLicenseNumbers.add(licenseNumber);
    const legalName = normalizeText(String(row[legalNameIndex ?? -1] || ""));
    const brands = splitBrands(String(row[brandsIndex ?? -1] || ""));
    const primaryBrand = brands[0] || legalName;
    const baseKey = resolveAlias(toCompactKey(primaryBrand), enablement.keyAliases);
    if (!baseKey) continue;

    const existingLicenseAuthority = licenseAuthorityByKey.get(baseKey);
    const cpoKey = existingLicenseAuthority && existingLicenseAuthority !== licenseNumber
      ? `${baseKey}-${toCompactKey(licenseNumber)}`
      : baseKey;
    licenseAuthorityByKey.set(cpoKey, licenseNumber);

    const override = enablement.overrides.get(baseKey) || {};
    const resolvedName = normalizeText(override.cpoName || primaryBrand || legalName || baseKey.toUpperCase());
    const legalNameShort = override.legalNameShort || shortenLegalName(legalName);
    const sourceType = normalizeSourceType(override.sourceType, "official");
    const targetUrlHint = normalizeText(String(override.targetUrlHint || "")) || null;
    const scraperKey = resolveAlias(toCompactKey(override.scraperKey || baseKey), enablement.keyAliases) || baseKey;

    let enabled = enablement.defaultEnabled;
    if (enablement.enabledSet.has(baseKey)) enabled = true;
    if (enablement.disabledSet.has(baseKey)) enabled = false;
    if (override.enabled !== undefined) enabled = Boolean(override.enabled);
    if (enabled && !supportedSet.has(baseKey)) {
      enabled = false;
    }

    const computedPriority = override.priority ?? priorityCounter * 10;
    priorityCounter += 1;

    const seed: CpoSourceConfigSeedItem = {
      cpoKey,
      cpoName: resolvedName,
      legalNameShort,
      tenantId: cpoKey,
      enabled,
      priority: computedPriority,
      scraperKey,
      sourceType,
      targetUrlHint,
      licenseNumber,
      licenseStatus: "active",
      registeredBrands: brands,
      catalogAuthority: "epdk",
    };

    seedMap.set(cpoKey, seed);
  }

  return [...seedMap.values()];
}

function mergeSupportedFallbacks(
  seeds: CpoSourceConfigSeedItem[],
  supportedReviewerKeys: string[],
  enablement: EnablementConfig,
): CpoSourceConfigSeedItem[] {
  const map = new Map<string, CpoSourceConfigSeedItem>();
  for (const seed of seeds) {
    map.set(seed.cpoKey, seed);
  }

  for (let index = 0; index < supportedReviewerKeys.length; index += 1) {
    const rawKey = supportedReviewerKeys[index];
    const cpoKey = resolveAlias(rawKey, enablement.keyAliases);
    if (!cpoKey || map.has(cpoKey)) continue;
    const override = enablement.overrides.get(cpoKey) || {};
    let enabled = enablement.defaultEnabled;
    if (enablement.enabledSet.has(cpoKey)) enabled = true;
    if (enablement.disabledSet.has(cpoKey)) enabled = false;
    if (override.enabled !== undefined) enabled = Boolean(override.enabled);
    map.set(cpoKey, {
      cpoKey,
      cpoName: normalizeText(override.cpoName || cpoKey.toUpperCase()),
      legalNameShort: override.legalNameShort || null,
      tenantId: cpoKey,
      enabled,
      priority: override.priority ?? (10_000 + index * 10),
      scraperKey: resolveAlias(toCompactKey(override.scraperKey || cpoKey), enablement.keyAliases) || cpoKey,
      sourceType: normalizeSourceType(override.sourceType, "official"),
      targetUrlHint: normalizeText(String(override.targetUrlHint || "")) || null,
      licenseNumber: null,
      licenseStatus: null,
      registeredBrands: [],
      catalogAuthority: null,
    });
  }

  return [...map.values()].sort((a, b) => {
    const priorityDiff = Number(a.priority || 0) - Number(b.priority || 0);
    if (priorityDiff !== 0) return priorityDiff;
    return a.cpoName.localeCompare(b.cpoName, "tr");
  });
}

function resolvePath(rawPath: string): string {
  const normalized = normalizeText(rawPath);
  if (!normalized) return "";
  if (path.isAbsolute(normalized)) return normalized;
  return path.resolve(process.cwd(), normalized);
}

export function buildCpoSourceConfigSeeds(options: CpoSourceCatalogOptions = {}): CpoSourceConfigSeedItem[] {
  const catalogPath = resolvePath(options.catalogCsvPath || env.CPO_CATALOG_CSV_PATH);
  const enablementPath = resolvePath(options.enablementPath || env.CPO_SCRAPER_ENABLEMENT_PATH);
  const supportedReviewerKeys = [...new Set(
    (Array.isArray(options.supportedReviewerKeys) ? options.supportedReviewerKeys : [])
      .map((item: string) => toCompactKey(item))
      .filter((item): item is string => Boolean(item)),
  )];
  const signature = [
    catalogPath,
    safeStatMtimeMs(catalogPath),
    enablementPath,
    safeStatMtimeMs(enablementPath),
    supportedReviewerKeys.join(","),
  ].join("|");

  if (sourceCatalogCache?.signature === signature) {
    return sourceCatalogCache.seeds.map((item) => ({ ...item }));
  }

  const enablement = readEnablementConfig(enablementPath);
  const csvSeeds = buildSeedsFromCsv(catalogPath, supportedReviewerKeys, enablement);
  const seeds = mergeSupportedFallbacks(csvSeeds, supportedReviewerKeys, enablement);
  const enabledCount = seeds.filter((item) => item.enabled).length;
  logger.info(
    {
      catalogPath,
      enablementPath,
      totalSeededCpos: seeds.length,
      enabledSeededCpos: enabledCount,
      supportedReviewerCount: supportedReviewerKeys.length,
    },
    "cpo_source_catalog_loaded",
  );
  sourceCatalogCache = {
    signature,
    seeds,
  };
  return seeds.map((item) => ({ ...item }));
}
