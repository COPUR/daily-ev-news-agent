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
  CpoTimedFeeStep,
} from "./types.js";

const ZES_PRICING_URL = "https://zes.net/tr/fiyatlandirma";

function parseTurkishNumber(raw: string): number | null {
  const normalized = String(raw || "")
    .replace(/\u00a0/g, " ")
    .trim()
    .replace(/\./g, "")
    .replace(",", ".")
    .replace(/[^\d.-]/g, "");
  if (!normalized) return null;
  const value = Number(normalized);
  return Number.isFinite(value) ? value : null;
}

function normalizeText(raw: string): string {
  return String(raw || "")
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function connectorTypeFromCategory(categoryName: string): CpoConnectorType {
  const text = categoryName.toLowerCase();
  if (text.startsWith("ac")) return "ac";
  if (text.startsWith("dc") || text.startsWith("hpc")) return "dc";
  return "other";
}

function tariffCodeFromCategoryAndLabel(categoryName: string, label: string): string {
  const categoryPrefix = categoryName
    .replace(/\s+soket$/i, "")
    .replace(/\s+/g, "-")
    .toUpperCase();
  const normalizedLabel = normalizeText(label)
    .replace(/[’'`]/g, "")
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toUpperCase();
  return `${categoryPrefix}-${normalizedLabel || "TARIFE"}`;
}

function extractTimedFeeSteps(text: string): CpoTimedFeeStep[] {
  const steps: CpoTimedFeeStep[] = [];
  const pattern = /(\d+)\s*dk\s*sonra\s*([0-9][0-9.,]*)\s*TL/gi;
  for (const match of text.matchAll(pattern)) {
    const afterMinutes = Number(match[1]);
    const feeTl = parseTurkishNumber(String(match[2] || ""));
    if (!Number.isFinite(afterMinutes) || feeTl === null) continue;
    steps.push({ afterMinutes, feeTl });
  }
  return steps.sort((a, b) => a.afterMinutes - b.afterMinutes);
}

function extractZesTariffs(html: string): { lines: CpoTariffLine[]; warnings: string[] } {
  const warnings: string[] = [];
  const $ = loadHtmlDocument(html);
  const lines: CpoTariffLine[] = [];

  const cards = $("div.py-6.px-4.rounded-2xl.border").toArray();
  for (const card of cards) {
    const heading = normalizeText(
      $(card)
        .find("div")
        .toArray()
        .map((node) => $(node).text())
        .find((text) => /Soket Tarifesi/i.test(text)) || "",
    );
    if (!heading) continue;

    const categoryName = normalizeText(heading.replace(/\s*Tarifesi$/i, ""));
    const connectorType = connectorTypeFromCategory(categoryName);

    const rows = $(card)
      .find("div.flex.items-center")
      .toArray()
      .filter((row) => /(?:TL|₺)\s*\/\s*kWh/i.test(normalizeText($(row).text())));

    for (const row of rows) {
      const texts = $(row)
        .children("div")
        .toArray()
        .map((node) => normalizeText($(node).text()))
        .filter(Boolean);

      const priceText = texts.find((text) => /(?:TL|₺)\s*\/\s*kWh/i.test(text)) || "";
      const connectorLabel = texts.find((text) => text !== priceText) || "";
      const priceMatch = priceText.match(/([0-9][0-9.,]*)\s*(?:TL|₺)\s*\/\s*kWh/i);
      const unitPriceTlPerKwh = parseTurkishNumber(String(priceMatch?.[1] || ""));

      if (!connectorLabel || unitPriceTlPerKwh === null) {
        warnings.push(`zes_row_parse_failed:${categoryName || "unknown"}`);
        continue;
      }

      lines.push({
        categoryName,
        tariffCode: tariffCodeFromCategoryAndLabel(categoryName, connectorLabel),
        connectorLabel,
        connectorType,
        unitPriceTlPerKwh,
        powerKwMin: null,
        powerKwMax: null,
        currency: "TRY",
        unit: "TL/kWh",
      });
    }
  }

  if (!lines.length) {
    warnings.push("zes_no_tariff_lines_found");
  }

  return { lines, warnings };
}

function extractZesPolicies(html: string): {
  policy: CpoPolicy;
  notes: string[];
} {
  const $ = loadHtmlDocument(html);
  const prose = $("div.prose").first();
  const paragraphTexts = prose
    .find("p")
    .toArray()
    .map((node) => normalizeText($(node).text()))
    .filter(Boolean);
  const proseText = normalizeText(paragraphTexts.join(" "));

  const timedSteps = extractTimedFeeSteps(proseText);
  const idleGraceMinutes = timedSteps.length ? timedSteps[0].afterMinutes : null;

  const reservationMatch = proseText.match(
    /DC\s*Soketlerde\s*([0-9][0-9.,]*)\s*TL,\s*AC\s*Soketlerde\s*([0-9][0-9.,]*)\s*TL/i,
  );
  const reservationNoShowDcTl = reservationMatch?.[1] ? parseTurkishNumber(reservationMatch[1]) : null;
  const reservationNoShowAcTl = reservationMatch?.[2] ? parseTurkishNumber(reservationMatch[2]) : null;

  const prerequisiteText =
    paragraphTexts.find((text) => /Misafir olarak şarj işlemine devam eden kullanıcılarımız/i.test(text)) || null;
  const guestMatch = prerequisiteText
    ? prerequisiteText.match(/([0-9][0-9.,]*)\s*TL\s*\/\s*kWh.*?işlem başına\s*([0-9][0-9.,]*)\s*TL/i)
    : null;
  const guestTariffTlPerKwh = guestMatch?.[1] ? parseTurkishNumber(guestMatch[1]) : null;
  const guestDepositTl = guestMatch?.[2] ? parseTurkishNumber(guestMatch[2]) : null;

  const parkLeadText =
    paragraphTexts.find((text) => /Enerji iletimi tamamlandıktan sonra/i.test(text)) ||
    "Enerji iletimi tamamlandıktan sonra aracınızı şarjdan çıkarmadığınız durumda ilave ücret yansıtılır.";

  const parkStepsText = timedSteps.map((step) => `${step.afterMinutes} dk: ${step.feeTl} TL`).join(", ");
  const reservationText =
    reservationNoShowDcTl !== null && reservationNoShowAcTl !== null
      ? `Rezervasyon kullanmama ücreti: DC ${reservationNoShowDcTl} TL, AC ${reservationNoShowAcTl} TL.`
      : null;

  const penaltyParts = [parkLeadText, parkStepsText ? `Park ücreti kademesi: ${parkStepsText}.` : null, reservationText].filter(
    Boolean,
  ) as string[];

  const notes: string[] = [];
  const effectiveDateMatch = proseText.match(/\b(\d{2})\.(\d{2})\.(20\d{2})\b/);
  if (effectiveDateMatch) {
    notes.push(`effective_from:${effectiveDateMatch[3]}-${effectiveDateMatch[2]}-${effectiveDateMatch[1]}`);
  }

  const feePolicy: CpoFeePolicy = {
    guestDepositTl,
    guestTariffTlPerKwh,
    idleFeeTlPerMinute: null,
    idleGraceMinutes,
    idleFeeSteps: timedSteps,
    reservationNoShowAcTl,
    reservationNoShowDcTl,
  };

  const clauses: CpoPolicy["clauses"] = {};
  if (prerequisiteText) {
    clauses.prereq = {
      key: "prereq",
      title: "Prerequisite",
      text: prerequisiteText,
      attributes: {
        guest_tariff_tl_per_kwh: feePolicy.guestTariffTlPerKwh,
        guest_deposit_tl: feePolicy.guestDepositTl,
      },
    };
  }
  if (penaltyParts.length) {
    clauses.penalty = {
      key: "penalty",
      title: "Penalty",
      text: penaltyParts.join(" "),
      attributes: {
        idle_grace_minutes: feePolicy.idleGraceMinutes,
        idle_fee_steps: feePolicy.idleFeeSteps,
        reservation_no_show_dc_tl: feePolicy.reservationNoShowDcTl,
        reservation_no_show_ac_tl: feePolicy.reservationNoShowAcTl,
      },
    };
  }
  if (feePolicy.guestTariffTlPerKwh !== null || feePolicy.guestDepositTl !== null) {
    clauses.guest_pricing = {
      key: "guest_pricing",
      title: "Guest Pricing",
      text:
        prerequisiteText ||
        "Misafir ücretlendirmesi halka açık ağ tarifesi ve işlem başı tahsilat kuralına göre uygulanır.",
      attributes: {
        guest_tariff_tl_per_kwh: feePolicy.guestTariffTlPerKwh,
        guest_deposit_tl: feePolicy.guestDepositTl,
      },
    };
  }
  if (feePolicy.idleFeeSteps.length || feePolicy.idleFeeTlPerMinute !== null) {
    const idleText = feePolicy.idleFeeSteps.length
      ? `Park ücreti kademesi: ${feePolicy.idleFeeSteps.map((step) => `${step.afterMinutes} dk: ${step.feeTl} TL`).join(", ")}.`
      : "Park/idle ücreti uygulanır.";
    clauses.idle_parking = {
      key: "idle_parking",
      title: "Idle / Parking Fee",
      text: idleText,
      attributes: {
        idle_grace_minutes: feePolicy.idleGraceMinutes,
        idle_fee_tl_per_minute: feePolicy.idleFeeTlPerMinute,
        idle_fee_steps: feePolicy.idleFeeSteps,
      },
    };
  }
  if (feePolicy.reservationNoShowAcTl !== null || feePolicy.reservationNoShowDcTl !== null) {
    clauses.reservation_no_show = {
      key: "reservation_no_show",
      title: "Reservation No-show Fee",
      text:
        reservationText ||
        `Rezervasyon kullanmama ücreti: DC ${feePolicy.reservationNoShowDcTl ?? "-"} TL, AC ${feePolicy.reservationNoShowAcTl ?? "-"} TL.`,
      attributes: {
        reservation_no_show_dc_tl: feePolicy.reservationNoShowDcTl,
        reservation_no_show_ac_tl: feePolicy.reservationNoShowAcTl,
      },
    };
  }
  if (effectiveDateMatch) {
    clauses.commercial_note = {
      key: "commercial_note",
      title: "Commercial Note",
      text: `${effectiveDateMatch[1]}.${effectiveDateMatch[2]}.${effectiveDateMatch[3]} tarihi itibarıyla geçerlidir.`,
      attributes: {
        effective_from: `${effectiveDateMatch[3]}-${effectiveDateMatch[2]}-${effectiveDateMatch[1]}`,
      },
    };
  }

  return { policy: { clauses }, notes };
}

export function parseZesPricingFromHtml(html: string): {
  lines: CpoTariffLine[];
  policy: CpoPolicy;
  notes: string[];
  warnings: string[];
} {
  const { lines, warnings } = extractZesTariffs(html);
  const { policy, notes } = extractZesPolicies(html);
  return {
    lines,
    policy,
    notes,
    warnings,
  };
}

export async function reviewZesPricing(): Promise<CpoPricingReviewResult> {
  const fetchedAt = new Date().toISOString();
  let html = "";
  const warnings: string[] = [];

  try {
    const response = await axios.get(ZES_PRICING_URL, {
      timeout: env.REQUEST_TIMEOUT_SECONDS * 1000,
      headers: { "User-Agent": env.USER_AGENT },
      validateStatus: () => true,
    });
    if (response.status >= 400) {
      warnings.push(`zes_page_fetch_failed:status:${response.status}`);
    } else {
      html = String(response.data || "");
    }
  } catch (error) {
    warnings.push(`zes_page_fetch_failed:${formatError(error)}`);
  }

  const parsed = parseZesPricingFromHtml(html);

  return {
    cpoKey: "zes",
    cpoName: "ZES",
    sourceType: "official",
    pricingUrl: normalizeUrl(ZES_PRICING_URL),
    fetchedAt,
    sourceUpdatedAt: null,
    lines: parsed.lines,
    policy: parsed.policy,
    notes: parsed.notes,
    warnings: [...warnings, ...parsed.warnings],
  };
}
