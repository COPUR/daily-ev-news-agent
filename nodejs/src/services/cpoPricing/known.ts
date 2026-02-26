import { reviewGenericCpoPricing } from "./generic.js";
import type { CpoPriceSourceType, CpoPricingReviewResult } from "./types.js";

type KnownCpoParserDefinition = {
  cpoKey: string;
  cpoName: string;
  sourceType: CpoPriceSourceType;
  pricingUrlHint: string;
};

export const knownCpoParserDefinitions: Record<string, KnownCpoParserDefinition> = {
  trugo: {
    cpoKey: "trugo",
    cpoName: "Trugo",
    sourceType: "official",
    pricingUrlHint: "https://www.trugo.com.tr/price",
  },
  esarj: {
    cpoKey: "esarj",
    cpoName: "Eşarj",
    sourceType: "official",
    pricingUrlHint: "https://esarj.com/fiyatlandirma",
  },
  shell: {
    cpoKey: "shell",
    cpoName: "Shell Recharge",
    sourceType: "official",
    pricingUrlHint: "https://www.shell.com.tr/suruculer/shell-recharge-turkiye/fiyat-tarifesi.html",
  },
  epower: {
    cpoKey: "epower",
    cpoName: "Petrol Ofisi e-POwer",
    sourceType: "official",
    pricingUrlHint: "https://www.petrolofisi.com.tr/urun-ve-hizmetler/e-power",
  },
  aksasarj: {
    cpoKey: "aksasarj",
    cpoName: "Aksa Şarj",
    sourceType: "official",
    pricingUrlHint: "https://www.aksasarj.com.tr/tr/ucretler",
  },
  sarjet: {
    cpoKey: "sarjet",
    cpoName: "Şarjet",
    sourceType: "official",
    pricingUrlHint: "https://www.oto-jet.com.tr/fiyatlarimiz.html",
  },
  voltrun: {
    cpoKey: "voltrun",
    cpoName: "Voltrun",
    sourceType: "official",
    pricingUrlHint: "https://www.voltrun.com/voltrun-uyelik-tarife/",
  },
  tuncmatik: {
    cpoKey: "tuncmatik",
    cpoName: "Tunçmatik CHARGE",
    sourceType: "official",
    pricingUrlHint: "https://tuncmatikcharge.com/fiyatlar/",
  },
  mycharge: {
    cpoKey: "mycharge",
    cpoName: "MyCharge",
    sourceType: "official",
    pricingUrlHint: "https://mycharge.com.tr/tarifeler/",
  },
  sharznet: {
    cpoKey: "sharznet",
    cpoName: "Sharz.net",
    sourceType: "official",
    pricingUrlHint: "https://www.sharz.net/tarifeler",
  },
  beefull: {
    cpoKey: "beefull",
    cpoName: "beefull",
    sourceType: "official",
    pricingUrlHint: "https://beefull.com/fiyatlar",
  },
  tamsarj: {
    cpoKey: "tamsarj",
    cpoName: "TAMŞARJ",
    sourceType: "official",
    pricingUrlHint: "https://tam-sarj.com/tarifeler",
  },
  evbee: {
    cpoKey: "evbee",
    cpoName: "evbee",
    sourceType: "official",
    pricingUrlHint: "https://www.ev-bee.com/sabit-sarj-istasyonlari-fiyat-listesi",
  },
  tesla: {
    cpoKey: "tesla",
    cpoName: "Tesla Supercharger",
    sourceType: "official",
    pricingUrlHint: "https://www.tesla.com/tr_tr/support/charging/supercharger/fees",
  },
};

function normalizeCpoKey(raw: string): string {
  return String(raw || "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export function listKnownCpoParserKeys(): string[] {
  return Object.keys(knownCpoParserDefinitions).sort((a, b) => a.localeCompare(b));
}

export async function reviewKnownCpoPricingByKey(cpoKey: string): Promise<CpoPricingReviewResult> {
  const key = normalizeCpoKey(cpoKey);
  const definition = knownCpoParserDefinitions[key];
  if (!definition) {
    throw new Error(`Unknown known CPO parser key: ${cpoKey || "(empty)"}`);
  }
  return reviewGenericCpoPricing(definition);
}
