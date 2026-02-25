import { describe, expect, it } from "vitest";
import { formatCpoPricingForDisplay } from "../src/services/cpoPricing/presentation.js";
import type { CpoPricingReviewResult } from "../src/services/cpoPricing/types.js";

describe("cpo pricing presentation", () => {
  it("formats category blocks as expected for AC/DC sections", () => {
    const sample: CpoPricingReviewResult = {
      cpoKey: "solarsarj",
      cpoName: "SolarSarj",
      sourceType: "official",
      pricingUrl: "https://solarsarj.org/fiyatlar",
      fetchedAt: "2026-02-25T00:00:00.000Z",
      sourceUpdatedAt: "2026-01-14T07:47:01.000Z",
      lines: [
        {
          categoryName: "DC Soket",
          tariffCode: "DC CCS-02",
          connectorLabel: "DC CCS-02",
          connectorType: "dc",
          unitPriceTlPerKwh: 15.49,
          powerKwMin: 60,
          powerKwMax: 180,
          currency: "TRY",
          unit: "TL/kWh",
        },
        {
          categoryName: "AC Soket",
          tariffCode: "AC-01",
          connectorLabel: "AC-01",
          connectorType: "ac",
          unitPriceTlPerKwh: 8.69,
          powerKwMin: 10,
          powerKwMax: 20,
          currency: "TRY",
          unit: "TL/kWh",
        },
      ],
      policy: {
        clauses: {
          prereq: {
            key: "prereq",
            title: "Prerequisite",
            text: "Misafir olarak şarj işlemine devam eden kullanıcılarımızdan işlem başına 950 TL'lik bir tutar tahsil edilir. İşlem sonunda tüketime bağlı hesaplanan işlem ücreti bu tutardan düşülerek kalan meblağ iade edilir.",
          },
          penalty: {
            key: "penalty",
            title: "Penalty",
            text: "İşleminiz tamamlandığında soketinizi çekmeniz gerekir. 15 dakika sonrası halen aracınızın çekilmemesi durumunda şarj istasyonunun kullanımını engellemiş olacağınızdan ilave her dakika başına 7 TL bedel yansıtılacaktır.",
          },
        },
      },
      notes: [],
      warnings: [],
    };

    const formatted = formatCpoPricingForDisplay(sample);
    expect(formatted).toContain("AC Soket");
    expect(formatted).toContain("Tüketim");
    expect(formatted).toContain("Fiyat / Birim");
    expect(formatted).toContain(" AC-01");
    expect(formatted).toContain("8,69 TL/kWh");
    expect(formatted).toContain("DC Soket");
    expect(formatted).toContain(" DC CCS-02");
    expect(formatted).toContain("15,49 TL/kWh");
    expect(formatted).toContain("Prerequisite");
    expect(formatted).toContain("işlem başına 950 TL'lik bir tutar");
    expect(formatted).toContain("Penalty");
    expect(formatted).toContain("her dakika başına 7 TL bedel");
  });
});
