import type {
  CpoPriceChangeLine,
  CpoPriceChangeType,
  CpoPricingLineCollectionItem,
} from "./types.js";

function round(value: number): number {
  return Number(value.toFixed(6));
}

function lineKey(line: CpoPricingLineCollectionItem): string {
  return `${String(line.categoryName || "").trim().toLowerCase()}|${String(line.tariffCode || "")
    .trim()
    .toUpperCase()}|${String(line.connectorLabel || "").trim().toLowerCase()}`;
}

function compareType(oldPrice: number | null, newPrice: number | null): CpoPriceChangeType {
  if (oldPrice === null && newPrice !== null) return "added";
  if (oldPrice !== null && newPrice === null) return "removed";
  if (oldPrice === null || newPrice === null) return "unchanged";
  const delta = round(newPrice - oldPrice);
  if (delta > 0) return "increase";
  if (delta < 0) return "decrease";
  return "unchanged";
}

export function comparePricingLines(
  previousLines: CpoPricingLineCollectionItem[],
  currentLines: CpoPricingLineCollectionItem[],
): CpoPriceChangeLine[] {
  const previousMap = new Map<string, CpoPricingLineCollectionItem>();
  const currentMap = new Map<string, CpoPricingLineCollectionItem>();

  for (const line of previousLines) {
    previousMap.set(lineKey(line), line);
  }
  for (const line of currentLines) {
    currentMap.set(lineKey(line), line);
  }

  const allKeys = [...new Set([...previousMap.keys(), ...currentMap.keys()])].sort((a, b) => a.localeCompare(b));
  const changes: CpoPriceChangeLine[] = [];

  for (const key of allKeys) {
    const prev = previousMap.get(key) || null;
    const curr = currentMap.get(key) || null;
    const oldPrice = prev ? Number(prev.unitPriceTlPerKwh) : null;
    const newPrice = curr ? Number(curr.unitPriceTlPerKwh) : null;
    const changeType = compareType(oldPrice, newPrice);

    let deltaAmount: number | null = null;
    let deltaPercent: number | null = null;
    if (oldPrice !== null && newPrice !== null) {
      deltaAmount = round(newPrice - oldPrice);
      deltaPercent = oldPrice > 0 ? round((deltaAmount / oldPrice) * 100) : null;
    } else if (oldPrice === null && newPrice !== null) {
      deltaAmount = round(newPrice);
      deltaPercent = null;
    } else if (oldPrice !== null && newPrice === null) {
      deltaAmount = round(-oldPrice);
      deltaPercent = -100;
    }

    const base = curr || prev;
    if (!base) continue;

    changes.push({
      changeType,
      categoryName: base.categoryName,
      tariffCode: base.tariffCode,
      connectorLabel: base.connectorLabel,
      connectorType: base.connectorType,
      oldPriceTlPerKwh: oldPrice,
      newPriceTlPerKwh: newPrice,
      deltaAmountTlPerKwh: deltaAmount,
      deltaPercent,
      absoluteDeltaTlPerKwh: deltaAmount === null ? 0 : round(Math.abs(deltaAmount)),
      absoluteDeltaPercent: deltaPercent === null ? null : round(Math.abs(deltaPercent)),
    });
  }

  return changes.sort((a, b) => {
    if (b.absoluteDeltaTlPerKwh !== a.absoluteDeltaTlPerKwh) {
      return b.absoluteDeltaTlPerKwh - a.absoluteDeltaTlPerKwh;
    }
    return a.tariffCode.localeCompare(b.tariffCode, "tr");
  });
}
