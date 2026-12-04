import axios from "axios";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseGenericCpoPricingFromHtml, reviewGenericCpoPricing } from "../src/services/cpoPricing/generic.js";

describe("generic cpo pricing parser", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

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

  it("returns structured result even when target URL is missing without hitting live network", async () => {
    const getSpy = vi.spyOn(axios, "get").mockResolvedValueOnce({
      status: 404,
      data: "",
    } as any);

    const result = await reviewGenericCpoPricing({
      cpoKey: "teknus",
      cpoName: "Teknus",
      sourceType: "official",
      pricingUrlHint: null,
    });

    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(result.cpoKey).toBe("teknus");
    expect(result.pricingUrl).toContain("epdk.gov.tr");
    expect(result.warnings.some((item) => item.includes("generic_pricing_url_missing"))).toBe(true);
    expect(result.warnings).toContain("generic_page_fetch_failed:status:404");
  });

  it("handles aggregator fallback and network errors deterministically", async () => {
    const getSpy = vi.spyOn(axios, "get").mockRejectedValueOnce(new Error("connect ETIMEDOUT"));

    const result = await reviewGenericCpoPricing({
      cpoKey: "samplecpo",
      cpoName: "",
      sourceType: "aggregator",
      pricingUrlHint: null,
    });

    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(result.cpoName).toBe("SAMPLECPO");
    expect(result.pricingUrl).toContain("tumsarjlar.com");
    expect(result.warnings).toContain("generic_pricing_url_missing");
    expect(result.warnings.some((item) => item.startsWith("generic_page_fetch_failed:"))).toBe(true);
  });

  it("extracts tariff lines and sourceUpdatedAt from fetched HTML", async () => {
    const html = `
      <html>
        <head><meta property="article:modified_time" content="2026-12-01T10:00:00Z" /></head>
        <body>
          <table>
            <tr><td>AC-02</td><td>9,25 TL/kWh</td></tr>
          </table>
        </body>
      </html>
    `;
    vi.spyOn(axios, "get").mockResolvedValueOnce({ status: 200, data: html } as any);

    const result = await reviewGenericCpoPricing({
      cpoKey: "samplecpo",
      cpoName: "Sample CPO",
      sourceType: "official",
      pricingUrlHint: "https://example.com/tariffs",
    });

    expect(result.sourceUpdatedAt).toBe("2026-12-01T10:00:00.000Z");
    expect(result.notes).toContain("source_updated_at:2026-12-01T10:00:00.000Z");
    expect(result.lines.some((line) => line.tariffCode === "AC-02" && line.unitPriceTlPerKwh === 9.25)).toBe(true);
  });
});

