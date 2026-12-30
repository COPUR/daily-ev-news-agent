import axios from "axios";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseZesPricingFromHtml, reviewZesPricing } from "../src/services/cpoPricing/zes.js";

describe("zes pricing parser", () => {
  it("extracts AC/DC/HPC tariffs and policy fields", () => {
    const html = `
      <div class="py-6 px-4 rounded-2xl border border-[#EBEBEB]">
        <div class="text-xl">AC Soket Tarifesi</div>
        <div class="flex flex-col gap-y-2 mt-2">
          <div class="py-4 px-3 rounded-2xl flex items-center text-sm">
            <img src="ac.png" />
            <div class="text-[#171717]">22 kW Soketler</div>
            <div class="ml-auto">9,99 ₺/kWh</div>
          </div>
        </div>
      </div>
      <div class="py-6 px-4 rounded-2xl border border-[#EBEBEB]">
        <div class="text-xl">DC Soket Tarifesi</div>
        <div class="flex flex-col gap-y-2 mt-2">
          <div class="py-4 px-3 rounded-2xl flex items-center text-sm">
            <img src="dc.png" />
            <div class="text-[#171717]">180 kW'ın altı</div>
            <div class="ml-auto">12,99 ₺/kWh</div>
          </div>
        </div>
      </div>
      <div class="py-6 px-4 rounded-2xl border border-[#EBEBEB]">
        <div class="text-xl">HPC Soket Tarifesi</div>
        <div class="flex flex-col gap-y-2 mt-2">
          <div class="py-4 px-3 rounded-2xl flex items-center text-sm">
            <img src="hpc.png" />
            <div class="text-[#171717]">180 kW - 720 kW arası</div>
            <div class="ml-auto">16,49 ₺/kWh</div>
          </div>
        </div>
      </div>
      <div class="prose">
        <p><strong>Park Ücreti:</strong></p>
        <p>Enerji iletimi tamamlandıktan sonra aracınızı şarjdan çıkarmadığınız durumda diğer elektrikli araçların kullanımını engellemiş olduğunuzdan dolayı şarjın tamamlanmasından,</p>
        <p>15 dk sonra <strong>150 TL</strong></p>
        <p>30 dk sonra <strong>300 TL</strong></p>
        <p>45 dk sonra <strong>450 TL</strong></p>
        <p>60 dk sonra <strong>500 TL</strong> ilave ücret yansıtılacaktır.</p>
        <p><strong>Rezervasyon Kullanmama Ücreti:</strong></p>
        <p>Yaptığınız rezervasyonu iptal etmeksizin kullanmamanız durumunda DC Soketlerde <strong>200 TL</strong>, AC Soketlerde <strong>50 TL</strong> ücret yansıtılacaktır.</p>
        <p><strong>Misafir olarak şarj işlemine devam eden kullanıcılarımız,</strong> halka açık ağ tarifesine uygulanan <strong>16,49 TL/kWh</strong> bedeli ile ücretlendirilir ve işlem başına <strong>1.125 TL</strong>'lik bir tutar tahsil edilir. İşlem sonunda tüketime bağlı hesaplanan işlem ücreti bu tutardan düşülerek kalan meblağ iade edilir.</p>
        <p>*07.01.2026 tarihi itibariyle geçerli olan yeni fiyat tarifesidir.</p>
      </div>
    `;

    const parsed = parseZesPricingFromHtml(html);
    expect(parsed.warnings).toEqual([]);
    expect(parsed.lines).toHaveLength(3);

    const ac = parsed.lines.find((line) => line.categoryName === "AC Soket");
    expect(ac).toMatchObject({
      connectorType: "ac",
      connectorLabel: "22 kW Soketler",
      unitPriceTlPerKwh: 9.99,
    });

    const hpc = parsed.lines.find((line) => line.categoryName === "HPC Soket");
    expect(hpc).toMatchObject({
      connectorType: "dc",
      unitPriceTlPerKwh: 16.49,
    });

    expect(parsed.policy.clauses.prereq?.attributes).toMatchObject({
      guest_deposit_tl: 1125,
      guest_tariff_tl_per_kwh: 16.49,
    });
    expect(parsed.policy.clauses.guest_pricing?.attributes).toMatchObject({
      guest_deposit_tl: 1125,
      guest_tariff_tl_per_kwh: 16.49,
    });
    expect(parsed.policy.clauses.idle_parking?.attributes).toMatchObject({
      idle_grace_minutes: 15,
    });
    expect(parsed.policy.clauses.idle_parking?.attributes?.idle_fee_steps).toEqual([
      { afterMinutes: 15, feeTl: 150 },
      { afterMinutes: 30, feeTl: 300 },
      { afterMinutes: 45, feeTl: 450 },
      { afterMinutes: 60, feeTl: 500 },
    ]);
    expect(parsed.policy.clauses.reservation_no_show?.attributes).toMatchObject({
      reservation_no_show_dc_tl: 200,
      reservation_no_show_ac_tl: 50,
    });
    expect(parsed.policy.clauses.prereq?.text).toContain("1.125 TL");
    expect(parsed.policy.clauses.penalty?.text).toContain("15 dk: 150 TL");
    expect(parsed.policy.clauses.commercial_note?.attributes).toMatchObject({
      effective_from: "2026-01-07",
    });
    expect(parsed.notes).toContain("effective_from:2026-01-07");
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reports warnings on empty HTML and reviews live responses with error handling", async () => {
    const empty = parseZesPricingFromHtml("<div></div>");
    expect(empty.lines).toEqual([]);
    expect(empty.warnings).toContain("zes_no_tariff_lines_found");

    vi.spyOn(axios, "get").mockResolvedValueOnce({
      status: 200,
      data: `
        <div class="py-6 px-4 rounded-2xl border">
          <div>AC Soket Tarifesi</div>
          <div class="flex items-center">
            <div>22 kW</div>
            <div>10,50 TL/kWh</div>
          </div>
        </div>
      `,
    } as never);
    const ok = await reviewZesPricing();
    expect(ok.cpoKey).toBe("zes");
    expect(ok.lines).toHaveLength(1);
    expect(ok.warnings).toEqual([]);

    vi.spyOn(axios, "get").mockResolvedValueOnce({ status: 503, data: "" } as never);
    const statusFail = await reviewZesPricing();
    expect(statusFail.warnings).toContain("zes_page_fetch_failed:status:503");

    vi.spyOn(axios, "get").mockRejectedValueOnce(new Error("timeout"));
    const netFail = await reviewZesPricing();
    expect(netFail.warnings.some((w) => w.startsWith("zes_page_fetch_failed:"))).toBe(true);
  });
});
