import { reviewSolarsarjPricing } from "./solarsarj.js";
import { reviewZesPricing } from "./zes.js";
import { reviewGenericCpoPricing } from "./generic.js";
import { listKnownCpoParserKeys, reviewKnownCpoPricingByKey } from "./known.js";
import type { CpoPricingReviewResult } from "./types.js";
import { buildCpoSourceConfigSeeds } from "../cpoPricingEngine/sourceCatalog.js";
import { logger } from "../../utils/logger.js";

type CpoReviewer = () => Promise<CpoPricingReviewResult>;

const canonicalReviewersBase: Record<string, CpoReviewer> = {
  solarsarj: reviewSolarsarjPricing,
  zes: reviewZesPricing,
};

const knownCanonicalReviewers: Record<string, CpoReviewer> = Object.fromEntries(
  listKnownCpoParserKeys().map((key) => [key, () => reviewKnownCpoPricingByKey(key)]),
);

const canonicalReviewers: Record<string, CpoReviewer> = {
  ...canonicalReviewersBase,
  ...knownCanonicalReviewers,
};

const reviewerAliases: Record<string, string> = {
  "solar-sarj": "solarsarj",
  "eşarj": "esarj",
  "e-power": "epower",
  "e power": "epower",
  "petrol ofisi e-power": "epower",
  "aksa şarj": "aksasarj",
  "aksa sarj": "aksasarj",
  "şarjet": "sarjet",
  "sarjet": "sarjet",
  "otojet": "sarjet",
  "tunçmatik": "tuncmatik",
  "tuncmatik": "tuncmatik",
  "sharz.net": "sharznet",
};

function normalizeReviewerKey(raw: string): string {
  return String(raw || "").trim().toLowerCase();
}

type CpoCatalogReviewerInfo = {
  cpoKey: string;
  cpoName: string;
  sourceType: "official" | "aggregator";
  pricingUrlHint: string | null;
};

const CATALOG_REVIEWER_CACHE_TTL_MS = 5_000;

let catalogReviewerCache: {
  loadedAtMs: number;
  keys: string[];
  map: Map<string, CpoCatalogReviewerInfo>;
} | null = null;

function loadCatalogReviewers(): { keys: string[]; map: Map<string, CpoCatalogReviewerInfo> } {
  if (catalogReviewerCache && Date.now() - catalogReviewerCache.loadedAtMs < CATALOG_REVIEWER_CACHE_TTL_MS) {
    return {
      keys: [...catalogReviewerCache.keys],
      map: new Map(catalogReviewerCache.map),
    };
  }

  const seeds = buildCpoSourceConfigSeeds({
    supportedReviewerKeys: Object.keys(canonicalReviewers),
  });
  const map = new Map<string, CpoCatalogReviewerInfo>();
  for (const seed of seeds) {
    const cpoKey = normalizeReviewerKey(seed.cpoKey);
    if (!cpoKey) continue;
    map.set(cpoKey, {
      cpoKey,
      cpoName: String(seed.cpoName || cpoKey.toUpperCase()).trim() || cpoKey.toUpperCase(),
      sourceType: seed.sourceType === "aggregator" ? "aggregator" : "official",
      pricingUrlHint: seed.targetUrlHint || null,
    });
  }

  const keys = [...map.keys()].sort((a, b) => a.localeCompare(b));
  logger.debug(
    {
      totalCatalogReviewers: keys.length,
      canonicalReviewerCount: Object.keys(canonicalReviewers).length,
    },
    "cpo_catalog_reviewers_loaded",
  );
  catalogReviewerCache = {
    loadedAtMs: Date.now(),
    keys,
    map,
  };
  return {
    keys: [...keys],
    map: new Map(map),
  };
}

export function resolveSupportedCpoKey(cpoKey: string): string | null {
  const key = normalizeReviewerKey(cpoKey);
  if (!key) return null;
  if (canonicalReviewers[key]) return key;
  const aliasTarget = reviewerAliases[key];
  if (aliasTarget && canonicalReviewers[aliasTarget]) return aliasTarget;
  const catalogKey = aliasTarget || key;
  if (loadCatalogReviewers().map.has(catalogKey)) return catalogKey;
  return null;
}

export function hasCpoReviewer(cpoKey: string): boolean {
  return resolveSupportedCpoKey(cpoKey) !== null;
}

export function listCanonicalCpoReviewers(): string[] {
  return [...Object.keys(canonicalReviewers)].sort((a, b) => a.localeCompare(b));
}

export function listSupportedCpoReviewers(): string[] {
  return [...new Set([...listCanonicalCpoReviewers(), ...loadCatalogReviewers().keys])]
    .sort((a, b) => a.localeCompare(b));
}

export async function reviewCpoPricing(cpoKey: string): Promise<CpoPricingReviewResult> {
  const key = resolveSupportedCpoKey(cpoKey);
  if (!key) {
    const known = listSupportedCpoReviewers().join(", ");
    throw new Error(`Unsupported CPO key: ${cpoKey || "(empty)"}. Known keys: ${known}`);
  }

  const reviewer = canonicalReviewers[key];
  if (reviewer) {
    logger.debug({ cpoKey: key, reviewerType: "canonical" }, "cpo_reviewer_selected");
    return await reviewer();
  }

  const catalogReviewer = loadCatalogReviewers().map.get(key);
  if (!catalogReviewer) {
    const known = listSupportedCpoReviewers().join(", ");
    throw new Error(`Unsupported CPO key: ${cpoKey || "(empty)"}. Known keys: ${known}`);
  }

  logger.debug(
    {
      cpoKey: key,
      reviewerType: "generic",
      sourceType: catalogReviewer.sourceType,
      hasPricingUrlHint: Boolean(catalogReviewer.pricingUrlHint),
    },
    "cpo_reviewer_selected",
  );
  return reviewGenericCpoPricing(catalogReviewer);
}
