import { describe, expect, it } from "vitest";
import { parseGenericCpoPricingFromHtml, reviewGenericCpoPricing } from "../src/services/cpoPricing/generic.js";

describe("generic cpo pricing parser", () => {
  it("extracts tariff lines and policy hints from generic html blocks", () => {
    const html = `
      <html>
        <body>
          <table>
            <tr><td>AC-01</td><td>8,69 TL/kWh</td></tr>
            <tr><td>DC CCS-01</td><td>12,49 TL/kWh</td></tr>
          </table>
          <p>Misafir olarak sarj islemine devam eden kullanicilarimizdan islem basina 950 TL tahsil edilir.</p>
          <p>15 dakika sonrasi her dakika basina 7 TL bedel yansitilir.</p>
        </body>
      </html>
    `;

    const parsed = parseGenericCpoPricingFromHtml(html);
    expect(parsed.lines.length).toBeGreaterThanOrEqual(2);
    expect(parsed.lines.find((line) => line.tariffCode === "AC-01")?.unitPriceTlPerKwh).toBe(8.69);
    expect(parsed.lines.find((line) => line.tariffCode.includes("DC CCS-01"))?.unitPriceTlPerKwh).toBe(12.49);
    expect(parsed.policy.clauses.prereq?.attributes).toMatchObject({
      guest_deposit_tl: 950,
    });
    expect(parsed.policy.clauses.penalty?.attributes).toMatchObject({
      idle_grace_minutes: 15,
      idle_fee_tl_per_minute: 7,
    });
  });

  it("returns structured result even when target URL is missing", async () => {
    const result = await reviewGenericCpoPricing({
      cpoKey: "teknus",
      cpoName: "Teknus",
      sourceType: "official",
      pricingUrlHint: null,
    });

    expect(result.cpoKey).toBe("teknus");
    expect(result.pricingUrl).toContain("epdk.gov.tr");
    expect(result.warnings.some((item) => item.includes("generic_pricing_url_missing"))).toBe(true);
  });
});

