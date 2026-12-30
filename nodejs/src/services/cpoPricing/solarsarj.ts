import axios from "axios";
import { loadHtmlDocument } from "../../infrastructure/html/htmlDocumentParser.js";
import { env } from "../../config/env.js";
import { formatError } from "../../utils/errors.js";
import { normalizeUrl } from "../../utils/url.js";
import type {
  CpoConnectorType,
  CpoFeePolicy,
  CpoPolicy,
  CpoPricingReviewResult,
  CpoTariffLine,
} from "./types.js";

const SOLARSARJ_WORDPRESS_PAGE_ENDPOINT =
  "https://solarsarj.org/wp-json/wp/v2/pages?slug=fiyatlar&_fields=modified_gmt,link,title.rendered,content.rendered";
const SOLARSARJ_DEFAULT_PRICING_URL = "https://solarsarj.org/fiyatlar/";

interface SolarsarjWordpressPage {
  modified_gmt?: string;
  link?: string;
  title?: {
    rendered?: string;
  };
  content?: {
    rendered?: string;
  };
}

function parseTurkishNumber(raw: string): number | null {
  const normalized = String(raw || "")
    .trim()
    .replace(/\./g, "")
    .replace(",", ".")
    .replace(/[^\d.-]/g, "");
  if (!normalized) return null;
  const value = Number(normalized);
  return Number.isFinite(value) ? value : null;
}

function parseUtcDateString(raw: string | undefined): string | null {
  const value = String(raw || "").trim();
  if (!value) return null;
  const candidate = value.endsWith("Z") ? value : `${value}Z`;
  const date = new Date(candidate);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function formatTlValue(value: number): string {
  const fraction = Number.isInteger(value) ? 0 : 2;
  return new Intl.NumberFormat("tr-TR", {
    minimumFractionDigits: fraction,
    maximumFractionDigits: 2,
  }).format(value);
}

function connectorTypeFromCode(code: string): CpoConnectorType {
  if (/^ac-/i.test(code)) return "ac";
  if (/^dc\b/i.test(code)) return "dc";
  return "other";
}

function categoryNameFromConnectorType(connectorType: CpoConnectorType): string {
  if (connectorType === "ac") return "AC Soket";
  if (connectorType === "dc") return "DC Soket";
  return "Diger";
}

function extractPowerBandMap(rendered: string): Map<string, { min: number | null; max: number | null }> {
  const map = new Map<string, { min: number | null; max: number | null }>();
  const pattern = /(AC-\d+|DC\s+CCS-\d+)\s+([0-9][0-9.,\s]*)\s*kW/gi;
  for (const match of rendered.matchAll(pattern)) {
    const code = String(match[1] || "").trim().replace(/\s+/g, " ").toUpperCase();
    const numberTokens = String(match[2] || "").match(/\d+(?:[.,]\d+)?/g) ?? [];
    const values = numberTokens
      .map((token) => parseTurkishNumber(token))
      .filter((value): value is number => value !== null)
      .sort((a, b) => a - b);
    map.set(code, {
      min: values.length ? values[0] : null,
      max: values.length ? values[values.length - 1] : null,
    });
  }
  return map;
}

function extractFeePolicy(rendered: string): CpoFeePolicy {
  let guestDepositTl: number | null = null;
  let idleFeeTlPerMinute: number | null = null;
  let idleGraceMinutes: number | null = null;

  const guestMatch = rendered.match(/Misafir[\s\S]{0,300}?<strong>\s*([0-9.,]+)\s*TL/i);
  if (guestMatch?.[1]) {
    guestDepositTl = parseTurkishNumber(guestMatch[1]);
  }

  const idleMatch = rendered.match(/(\d+)\s*dakika[\s\S]{0,180}?dakika[\s\S]{0,80}?<strong>\s*([0-9.,]+)\s*<\/strong>\s*TL/i);
  if (idleMatch?.[1]) {
    const grace = Number(idleMatch[1]);
    idleGraceMinutes = Number.isFinite(grace) ? grace : null;
  }
  if (idleMatch?.[2]) {
    idleFeeTlPerMinute = parseTurkishNumber(idleMatch[2]);
  }

  return {
    guestDepositTl,
    guestTariffTlPerKwh: null,
    idleFeeTlPerMinute,
    idleGraceMinutes,
    idleFeeSteps: [],
    reservationNoShowAcTl: null,
    reservationNoShowDcTl: null,
  };
}

function buildPolicyFromFeePolicy(feePolicy: CpoFeePolicy): CpoPolicy {
  const clauses: CpoPolicy["clauses"] = {};

  if (feePolicy.guestDepositTl !== null) {
    const text = `Misafir olarak şarj işlemine devam eden kullanıcılarımızdan işlem başına ${formatTlValue(
      feePolicy.guestDepositTl,
    )} TL'lik bir tutar tahsil edilir. İşlem sonunda tüketime bağlı hesaplanan işlem ücreti bu tutardan düşülerek kalan meblağ iade edilir.`;
    clauses.prereq = {
      key: "prereq",
      title: "Prerequisite",
      text,
      attributes: {
        guest_deposit_tl: feePolicy.guestDepositTl,
      },
    };
    clauses.guest_pricing = {
      key: "guest_pricing",
      title: "Guest Pricing",
      text,
      attributes: {
        guest_deposit_tl: feePolicy.guestDepositTl,
        guest_tariff_tl_per_kwh: feePolicy.guestTariffTlPerKwh,
      },
    };
  }

  if (feePolicy.idleGraceMinutes !== null && feePolicy.idleFeeTlPerMinute !== null) {
    const text = `İşleminiz tamamlandığında soketinizi çekmeniz gerekir. ${feePolicy.idleGraceMinutes} dakika sonrası halen aracınızın çekilmemesi durumunda şarj istasyonunun kullanımını engellemiş olacağınızdan ilave her dakika başına ${formatTlValue(
      feePolicy.idleFeeTlPerMinute,
    )} TL bedel yansıtılacaktır.`;
    clauses.penalty = {
      key: "penalty",
      title: "Penalty",
      text,
      attributes: {
        idle_grace_minutes: feePolicy.idleGraceMinutes,
        idle_fee_tl_per_minute: feePolicy.idleFeeTlPerMinute,
      },
    };
    clauses.idle_parking = {
      key: "idle_parking",
      title: "Idle / Parking Fee",
      text,
      attributes: {
        idle_grace_minutes: feePolicy.idleGraceMinutes,
        idle_fee_tl_per_minute: feePolicy.idleFeeTlPerMinute,
        idle_fee_steps: feePolicy.idleFeeSteps,
      },
    };
  }

  return { clauses };
}

export function parseSolarsarjPricingFromRenderedContent(rendered: string): {
  lines: CpoTariffLine[];
  policy: CpoPolicy;
  notes: string[];
  warnings: string[];
} {
  const warnings: string[] = [];
  const notes: string[] = [];
  const powerMap = extractPowerBandMap(rendered);

  const linePattern =
    /<div>\s*(?:<img[^>]*>\s*)?(AC-\d+|DC\s+CCS-\d+)\s*<\/div>\s*<div>\s*([0-9][0-9.,]*)\s*TL\s*\/\s*kWh\s*<\/div>/gi;
  const lines: CpoTariffLine[] = [];
  const seen = new Set<string>();

  for (const match of rendered.matchAll(linePattern)) {
    const rawCode = String(match[1] || "").trim().replace(/\s+/g, " ").toUpperCase();
    const price = parseTurkishNumber(String(match[2] || ""));
    if (price === null) {
      warnings.push(`price_parse_failed:${rawCode}`);
      continue;
    }
    const dedupeKey = `${rawCode}:${price.toFixed(4)}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const power = powerMap.get(rawCode) ?? { min: null, max: null };
    const connectorType = connectorTypeFromCode(rawCode);
    lines.push({
      categoryName: categoryNameFromConnectorType(connectorType),
      tariffCode: rawCode,
      connectorLabel: rawCode,
      connectorType,
      unitPriceTlPerKwh: price,
      powerKwMin: power.min,
      powerKwMax: power.max,
      currency: "TRY",
      unit: "TL/kWh",
    });
  }

  if (!lines.length) {
    warnings.push("no_tariff_lines_found");
  }

  const feePolicy = extractFeePolicy(rendered);
  const policy = buildPolicyFromFeePolicy(feePolicy);
  if (feePolicy.guestDepositTl !== null) {
    notes.push(`guest_deposit_tl:${feePolicy.guestDepositTl}`);
  }
  if (feePolicy.idleFeeTlPerMinute !== null) {
    notes.push(`idle_fee_tl_per_min:${feePolicy.idleFeeTlPerMinute}`);
  }
  if (feePolicy.idleGraceMinutes !== null) {
    notes.push(`idle_grace_minutes:${feePolicy.idleGraceMinutes}`);
  }

  return {
    lines: lines.sort((a, b) => a.tariffCode.localeCompare(b.tariffCode)),
    policy,
    notes,
    warnings,
  };
}

async function fetchSolarsarjPage(): Promise<{ page: SolarsarjWordpressPage | null; warnings: string[] }> {
  const warnings: string[] = [];
  try {
    const response = await axios.get(SOLARSARJ_WORDPRESS_PAGE_ENDPOINT, {
      timeout: env.REQUEST_TIMEOUT_SECONDS * 1000,
      headers: { "User-Agent": env.USER_AGENT },
      validateStatus: () => true,
    });

    if (response.status >= 400) {
      warnings.push(`solarsarj_page_fetch_failed:status:${response.status}`);
      return { page: null, warnings };
    }

    if (!Array.isArray(response.data) || response.data.length === 0) {
      warnings.push("solarsarj_page_fetch_empty");
      return { page: null, warnings };
    }

    const page = response.data[0] as SolarsarjWordpressPage;
    return { page, warnings };
  } catch (error) {
    warnings.push(`solarsarj_page_fetch_failed:${formatError(error)}`);
    return { page: null, warnings };
  }
}

export async function reviewSolarsarjPricing(): Promise<CpoPricingReviewResult> {
  const fetchedAt = new Date().toISOString();
  const { page, warnings: fetchWarnings } = await fetchSolarsarjPage();

  const renderedContent = String(page?.content?.rendered || "");
  const parsed = parseSolarsarjPricingFromRenderedContent(renderedContent);
  const title = String(page?.title?.rendered || "").trim();

  const notes = [...parsed.notes];
  if (title) {
    const textTitle = loadHtmlDocument(`<div>${title}</div>`).text().trim();
    if (textTitle) notes.push(`page_title:${textTitle}`);
  }

  return {
    cpoKey: "solarsarj",
    cpoName: "SolarSarj",
    sourceType: "official",
    pricingUrl: normalizeUrl(String(page?.link || SOLARSARJ_DEFAULT_PRICING_URL)),
    fetchedAt,
    sourceUpdatedAt: parseUtcDateString(page?.modified_gmt),
    lines: parsed.lines,
    policy: parsed.policy,
    notes,
    warnings: [...fetchWarnings, ...parsed.warnings],
  };
}
