import axios from "axios";
import { loadHtmlDocument } from "../../infrastructure/html/htmlDocumentParser.js";
import { env } from "../../config/env.js";
import { formatError } from "../../utils/errors.js";
import { normalizeUrl } from "../../utils/url.js";
import { logger } from "../../utils/logger.js";
import type {
  CpoConnectorType,
  CpoPolicy,
  CpoPricingReviewResult,
  CpoTariffLine,
} from "./types.js";

export interface GenericCpoReviewerInput {
  cpoKey: string;
  cpoName: string;
  sourceType: "official" | "aggregator";
  pricingUrlHint: string | null;
}

function normalizeText(raw: string): string {
  return String(raw || "")
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .trim();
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

function parseDateCandidate(raw: string): string | null {
  const value = normalizeText(raw);
  if (!value) return null;
  const parsed = new Date(value);
  if (Number.isFinite(parsed.getTime())) {
    return parsed.toISOString();
  }
  return null;
}

function inferConnectorType(text: string): CpoConnectorType {
  const value = normalizeText(text).toLowerCase();
  if (/dc|hpc|ccs|chademo|ultra/.test(value)) return "dc";
  if (/ac|type\s*2|soket/.test(value)) return "ac";
  return "other";
}

function categoryNameFromConnectorType(connectorType: CpoConnectorType): string {
  if (connectorType === "ac") return "AC Soket";
  if (connectorType === "dc") return "DC Soket";
  return "Diger";
}

function normalizeTariffCode(input: {
  label: string;
  connectorType: CpoConnectorType;
  fallbackIndex: number;
}): string {
  const label = normalizeText(input.label).toUpperCase();
  const explicitCode = label.match(/\b(AC[-\s]?\d{1,3}|DC(?:\s*CCS)?[-\s]?\d{1,3}|HPC[-\s]?\d{1,3})\b/i);
  if (explicitCode?.[1]) {
    return explicitCode[1].replace(/\s+/g, " ").toUpperCase();
  }

  const prefix = input.connectorType === "dc" ? "DC" : input.connectorType === "ac" ? "AC" : "OTHER";
  return `${prefix}-${String(input.fallbackIndex).padStart(2, "0")}`;
}

function parsePriceBlocks(text: string): Array<{ price: number; label: string }> {
  const blocks: Array<{ price: number; label: string }> = [];
  const pattern = /(?:^|[^\dA-Z-])([0-9]{1,3}(?:[.,][0-9]{1,2})?)\s*(?:TL|₺)\s*\/?\s*kWh/gi;
  for (const match of text.matchAll(pattern)) {
    const price = parseTurkishNumber(String(match[1] || ""));
    if (price === null) continue;
    const start = Math.max(0, (match.index || 0) - 80);
    const end = Math.min(text.length, (match.index || 0) + String(match[0] || "").length);
    const around = normalizeText(text.slice(start, end));
    const label = normalizeText(around.replace(match[0], ""));
    blocks.push({
      price,
      label: label || "Tarife",
    });
  }
  return blocks;
}

function dedupeLines(lines: CpoTariffLine[]): CpoTariffLine[] {
  const deduped: CpoTariffLine[] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    const key = `${line.tariffCode}|${line.connectorType}|${line.unitPriceTlPerKwh.toFixed(4)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(line);
  }
  return deduped.sort((a, b) => a.tariffCode.localeCompare(b.tariffCode));
}

export function parseGenericCpoPricingFromHtml(html: string): {
  lines: CpoTariffLine[];
  policy: CpoPolicy;
  notes: string[];
  warnings: string[];
} {
  const warnings: string[] = [];
  const notes: string[] = [];
  const $ = loadHtmlDocument(String(html || ""));
  const lines: CpoTariffLine[] = [];

  const counters: Record<CpoConnectorType, number> = {
    ac: 0,
    dc: 0,
    other: 0,
  };

  const pushLineFromCandidate = (labelRaw: string, price: number) => {
    const label = normalizeText(labelRaw || "Tarife");
    const connectorType = inferConnectorType(label);
    counters[connectorType] += 1;
    const tariffCode = normalizeTariffCode({
      label,
      connectorType,
      fallbackIndex: counters[connectorType],
    });
    lines.push({
      categoryName: categoryNameFromConnectorType(connectorType),
      tariffCode,
      connectorLabel: label,
      connectorType,
      unitPriceTlPerKwh: price,
      powerKwMin: null,
      powerKwMax: null,
      currency: "TRY",
      unit: "TL/kWh",
    });
  };

  const parseNodes = (nodes: any[]) => {
    for (const node of nodes) {
      const text = normalizeText($(node).text());
      if (!/(?:TL|₺)\s*\/?\s*kWh/i.test(text)) continue;
      const blocks = parsePriceBlocks(text);
      for (const block of blocks) {
        pushLineFromCandidate(block.label, block.price);
      }
    }
  };

  for (const row of $("tr").toArray()) {
    const cells = $(row).find("th,td").toArray();
    if (!cells.length) continue;
    const priceCellText = normalizeText(
      cells
        .map((cell) => normalizeText($(cell).text()))
        .find((text) => /(?:TL|₺)\s*\/?\s*kWh/i.test(text)) || "",
    );
    if (!priceCellText) continue;

    const label = normalizeText(
      cells
        .map((cell) => normalizeText($(cell).text()))
        .filter((text) => text && text !== priceCellText)
        .join(" "),
    ) || "Tarife";

    const blocks = parsePriceBlocks(priceCellText);
    for (const block of blocks) {
      pushLineFromCandidate(label || block.label, block.price);
    }
  }
  if (lines.length < 2) {
    parseNodes($("li").toArray());
  }
  if (lines.length < 2) {
    parseNodes($("p").toArray());
  }

  if (lines.length < 2) {
    const bodyText = normalizeText($("body").text());
    const blocks = parsePriceBlocks(bodyText);
    for (const block of blocks.slice(0, 24)) {
      pushLineFromCandidate(block.label, block.price);
    }
  }

  const bodyText = normalizeText($("body").text());

  const guestDepositMatch = bodyText.match(/(?:misafir|islem basina|işlem başına)[^.!?]{0,80}?([0-9][0-9.,]*)\s*TL/i);
  const guestTariffMatch = bodyText.match(/misafir[^.!?]{0,140}?([0-9][0-9.,]*)\s*(?:TL|₺)\s*\/?\s*kWh/i);
  const idleMatch = bodyText.match(
    /(\d+)\s*dakika[^.!?]{0,120}?(?:dakika basina|dakika başına|her dakika basina|her dakika başına)\s*([0-9][0-9.,]*)\s*TL/i,
  );
  const reservationMatch = bodyText.match(
    /DC[^.!?]{0,80}?([0-9][0-9.,]*)\s*TL[^.!?]{0,140}?AC[^.!?]{0,80}?([0-9][0-9.,]*)\s*TL/i,
  );

  const guestDepositTl = guestDepositMatch?.[1] ? parseTurkishNumber(guestDepositMatch[1]) : null;
  const guestTariffTlPerKwh = guestTariffMatch?.[1] ? parseTurkishNumber(guestTariffMatch[1]) : null;
  const idleGraceMinutes = idleMatch?.[1] ? Number(idleMatch[1]) : null;
  const idleFeeTlPerMinute = idleMatch?.[2] ? parseTurkishNumber(idleMatch[2]) : null;
  const reservationNoShowDcTl = reservationMatch?.[1] ? parseTurkishNumber(reservationMatch[1]) : null;
  const reservationNoShowAcTl = reservationMatch?.[2] ? parseTurkishNumber(reservationMatch[2]) : null;

  const clauses: CpoPolicy["clauses"] = {};
  if (guestDepositTl !== null || guestTariffTlPerKwh !== null) {
    const text = guestDepositTl !== null
      ? `Misafir kullanicilar icin islem basina ${guestDepositTl} TL tahsil edilir.`
      : "Misafir kullanici tarifesi uygulanir.";
    clauses.prereq = {
      key: "prereq",
      title: "Prerequisite",
      text,
      attributes: {
        guest_deposit_tl: guestDepositTl,
      },
    };
    clauses.guest_pricing = {
      key: "guest_pricing",
      title: "Guest Pricing",
      text,
      attributes: {
        guest_deposit_tl: guestDepositTl,
        guest_tariff_tl_per_kwh: guestTariffTlPerKwh,
      },
    };
  }
  if (idleGraceMinutes !== null || idleFeeTlPerMinute !== null) {
    const text = idleGraceMinutes !== null && idleFeeTlPerMinute !== null
      ? `${idleGraceMinutes} dakika sonrasinda dakika basina ${idleFeeTlPerMinute} TL idle/park ucreti uygulanir.`
      : "Idle/park ucreti uygulanir.";
    clauses.penalty = {
      key: "penalty",
      title: "Penalty",
      text,
      attributes: {
        idle_grace_minutes: idleGraceMinutes,
        idle_fee_tl_per_minute: idleFeeTlPerMinute,
      },
    };
    clauses.idle_parking = {
      key: "idle_parking",
      title: "Idle / Parking Fee",
      text,
      attributes: {
        idle_grace_minutes: idleGraceMinutes,
        idle_fee_tl_per_minute: idleFeeTlPerMinute,
        idle_fee_steps: [],
      },
    };
  }
  if (reservationNoShowAcTl !== null || reservationNoShowDcTl !== null) {
    const text = `Reservation no-show ucreti: DC ${reservationNoShowDcTl ?? "-"} TL, AC ${reservationNoShowAcTl ?? "-"} TL.`;
    clauses.reservation_no_show = {
      key: "reservation_no_show",
      title: "Reservation No-show Fee",
      text,
      attributes: {
        reservation_no_show_ac_tl: reservationNoShowAcTl,
        reservation_no_show_dc_tl: reservationNoShowDcTl,
      },
    };
  }

  if (guestDepositTl !== null) notes.push(`guest_deposit_tl:${guestDepositTl}`);
  if (idleGraceMinutes !== null) notes.push(`idle_grace_minutes:${idleGraceMinutes}`);
  if (idleFeeTlPerMinute !== null) notes.push(`idle_fee_tl_per_min:${idleFeeTlPerMinute}`);

  const deduped = dedupeLines(lines);
  if (!deduped.length) {
    warnings.push("generic_no_tariff_lines_found");
  }

  return {
    lines: deduped,
    policy: { clauses },
    notes,
    warnings,
  };
}

function extractSourceUpdatedAtFromHtml(html: string): string | null {
  const $ = loadHtmlDocument(String(html || ""));
  const candidates = [
    $("meta[property='article:modified_time']").attr("content"),
    $("meta[property='article:published_time']").attr("content"),
    $("meta[property='og:updated_time']").attr("content"),
    $("meta[name='last-modified']").attr("content"),
    $("time[datetime]").first().attr("datetime"),
  ];
  for (const candidate of candidates) {
    const parsed = parseDateCandidate(String(candidate || ""));
    if (parsed) return parsed;
  }
  return null;
}

export async function reviewGenericCpoPricing(input: GenericCpoReviewerInput): Promise<CpoPricingReviewResult> {
  const cpoKey = normalizeText(input.cpoKey).toLowerCase();
  const cpoName = normalizeText(input.cpoName) || cpoKey.toUpperCase();
  const sourceType = input.sourceType === "aggregator" ? "aggregator" : "official";
  const fetchedAt = new Date().toISOString();
  const warnings: string[] = [];
  const notes: string[] = [];

  let pricingUrl = normalizeText(String(input.pricingUrlHint || ""));
  if (!pricingUrl) {
    pricingUrl =
      sourceType === "aggregator"
        ? "https://tumsarjlar.com"
        : `https://epdk.gov.tr/cpo/${encodeURIComponent(cpoKey)}`;
    warnings.push("generic_pricing_url_missing");
  }

  logger.debug(
    {
      cpoKey,
      sourceType,
      pricingUrl,
      hasPricingUrlHint: Boolean(input.pricingUrlHint),
    },
    "cpo_generic_review_started",
  );

  let html = "";
  let fetchStatus: number | null = null;
  try {
    const response = await axios.get(pricingUrl, {
      timeout: env.REQUEST_TIMEOUT_SECONDS * 1000,
      headers: {
        "User-Agent": env.USER_AGENT,
      },
      validateStatus: () => true,
    });
    fetchStatus = response.status;
    if (response.status >= 400) {
      warnings.push(`generic_page_fetch_failed:status:${response.status}`);
    } else {
      html = String(response.data || "");
    }
  } catch (error) {
    warnings.push(`generic_page_fetch_failed:${formatError(error)}`);
  }

  const parsed = parseGenericCpoPricingFromHtml(html);
  const sourceUpdatedAt = extractSourceUpdatedAtFromHtml(html);
  if (sourceUpdatedAt) {
    notes.push(`source_updated_at:${sourceUpdatedAt}`);
  }

  logger.info(
    {
      cpoKey,
      sourceType,
      pricingUrl,
      fetchStatus,
      lineCount: parsed.lines.length,
      warningCount: warnings.length + parsed.warnings.length,
      hasPolicyClauses: Object.keys(parsed.policy.clauses || {}).length > 0,
    },
    "cpo_generic_review_completed",
  );

  return {
    cpoKey,
    cpoName,
    sourceType,
    pricingUrl: normalizeUrl(pricingUrl),
    fetchedAt,
    sourceUpdatedAt,
    lines: parsed.lines,
    policy: parsed.policy,
    notes: [...notes, ...parsed.notes],
    warnings: [...warnings, ...parsed.warnings],
  };
}
