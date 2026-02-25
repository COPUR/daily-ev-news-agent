import type { CpoPricingReviewResult, CpoTariffLine } from "./types.js";

function formatTlPerKwh(value: number): string {
  return `${new Intl.NumberFormat("tr-TR", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value)} TL/kWh`;
}

function categoryRank(name: string): number {
  const normalized = String(name || "").trim().toLowerCase();
  if (normalized === "ac soket") return 1;
  if (normalized === "dc soket") return 2;
  if (normalized === "hpc soket") return 3;
  return 10;
}

function sortLines(lines: CpoTariffLine[]): CpoTariffLine[] {
  return [...lines].sort((a, b) => {
    const catDiff = categoryRank(a.categoryName) - categoryRank(b.categoryName);
    if (catDiff !== 0) return catDiff;
    return a.tariffCode.localeCompare(b.tariffCode, "tr");
  });
}

export function formatCpoPricingForDisplay(result: CpoPricingReviewResult): string {
  const lines = sortLines(result.lines);
  const byCategory = new Map<string, CpoTariffLine[]>();
  for (const line of lines) {
    const category = String(line.categoryName || "").trim() || "Diger";
    if (!byCategory.has(category)) byCategory.set(category, []);
    byCategory.get(category)!.push(line);
  }

  const categories = [...byCategory.keys()].sort((a, b) => {
    const rankDiff = categoryRank(a) - categoryRank(b);
    if (rankDiff !== 0) return rankDiff;
    return a.localeCompare(b, "tr");
  });

  const out: string[] = [];
  for (const category of categories) {
    const categoryLines = byCategory.get(category) || [];
    out.push(category);
    out.push("Tüketim");
    out.push("Fiyat / Birim");
    for (const line of categoryLines) {
      const label = String(line.connectorLabel || line.tariffCode).trim();
      out.push(` ${label}`);
      out.push(formatTlPerKwh(line.unitPriceTlPerKwh));
    }
    out.push("");
  }

  const clauses = result.policy?.clauses ?? {};
  if (clauses.prereq?.text) {
    out.push("");
    out.push(clauses.prereq.title || "Prerequisite");
    out.push(clauses.prereq.text);
  }

  if (clauses.penalty?.text) {
    out.push("");
    out.push(clauses.penalty.title || "Penalty");
    out.push(clauses.penalty.text);
  }

  const extras = [
    clauses.guest_pricing,
    clauses.idle_parking,
    clauses.reservation_no_show,
    clauses.commercial_note,
    ...(clauses.other || []),
  ].filter(Boolean);
  for (const clause of extras) {
    if (!clause?.text) continue;
    if (clauses.prereq?.text && clause.text === clauses.prereq.text) continue;
    if (clauses.penalty?.text && clause.text === clauses.penalty.text) continue;
    out.push("");
    out.push(clause.title || "Clause");
    out.push(clause.text);
  }

  while (out.length > 0 && out[out.length - 1] === "") {
    out.pop();
  }

  return out.join("\n");
}
