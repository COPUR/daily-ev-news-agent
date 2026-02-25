import { describe, expect, it } from "vitest";
import { comparePricingLines } from "../src/services/cpoPricingEngine/comparison.js";
import type { CpoPricingLineCollectionItem } from "../src/services/cpoPricingEngine/types.js";

function line(
  pricingSnapshotId: string,
  tariffCode: string,
  price: number,
  categoryName = "AC Soket",
): CpoPricingLineCollectionItem {
  return {
    id: `${pricingSnapshotId}_${tariffCode}`,
    cpoKey: "mock",
    pricingSnapshotId,
    categoryName,
    tariffCode,
    connectorLabel: tariffCode,
    connectorType: categoryName.startsWith("DC") ? "dc" : "ac",
    unitPriceTlPerKwh: price,
    powerKwMin: null,
    powerKwMax: null,
    currency: "TRY",
    unit: "TL/kWh",
  };
}

describe("comparePricingLines", () => {
  it("calculates amount and percent deltas", () => {
    const previous = [line("s1", "AC-01", 10), line("s1", "AC-02", 12), line("s1", "DC-01", 14, "DC Soket")];
    const current = [line("s2", "AC-01", 11), line("s2", "AC-02", 12), line("s2", "AC-03", 9)];

    const changes = comparePricingLines(previous, current);

    const increased = changes.find((item) => item.tariffCode === "AC-01");
    expect(increased?.changeType).toBe("increase");
    expect(increased?.deltaAmountTlPerKwh).toBe(1);
    expect(increased?.deltaPercent).toBe(10);

    const unchanged = changes.find((item) => item.tariffCode === "AC-02");
    expect(unchanged?.changeType).toBe("unchanged");
    expect(unchanged?.deltaAmountTlPerKwh).toBe(0);

    const added = changes.find((item) => item.tariffCode === "AC-03");
    expect(added?.changeType).toBe("added");
    expect(added?.oldPriceTlPerKwh).toBeNull();
    expect(added?.newPriceTlPerKwh).toBe(9);

    const removed = changes.find((item) => item.tariffCode === "DC-01");
    expect(removed?.changeType).toBe("removed");
    expect(removed?.newPriceTlPerKwh).toBeNull();
    expect(removed?.deltaPercent).toBe(-100);
  });
});
