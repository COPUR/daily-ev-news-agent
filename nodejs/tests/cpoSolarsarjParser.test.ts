import { describe, expect, it } from "vitest";
import { parseSolarsarjPricingFromRenderedContent } from "../src/services/cpoPricing/solarsarj.js";

describe("solarsarj pricing parser", () => {
  it("extracts tariff lines, power bands, and fee policy from rendered content", () => {
    const rendered = `
      <div class="flex-container">
        <div><img src="energy-icon.png" /> AC-01</div>
        <div>8,69 TL/kWh</div>
      </div>
      <div class="flex-container">
        <div><img src="energy-icon.png" /> AC-02</div>
        <div>9,49 TL/kWh</div>
      </div>
      <div class="flex-container">
        <div><img src="energy-icon.png" /> AC-03</div>
        <div>9,99 TL/kWh</div>
      </div>
      <div class="flex-container">
        <div><img src="energy-icon.png" /> AC-04</div>
        <div>12,99 TL/kWh</div>
      </div>
      <div class="flex-container">
        <div><img src="energy-icon.png" /> DC CCS-01</div>
        <div>9,89 TL/kWh</div>
      </div>
      <div class="flex-container">
        <div><img src="energy-icon.png" /> DC CCS-02</div>
        <div>15,49 TL/kWh</div>
      </div>
      <div class="flex-container">
        <div><img src="energy-icon.png" /> DC CCS-03</div>
        <div>11,89 TL/kWh</div>
      </div>
      <div class="flex-container">
        <div><img src="energy-icon.png" /> DC CCS-04</div>
        <div>13,49 TL/kWh</div>
      </div>
      <p>
        Misafir olarak sarj islemine devam eden kullanicilarimizdan islem basina <strong>950 TL</strong>
        tahsil edilir.
      </p>
      <p>
        Isleminiz tamamlandiginda soketinizi cekmeniz gerekir. 15 dakika sonrasi aracinizin cekilmemesi
        durumunda ilave her dakika basina <strong>7</strong> TL bedel yansitilacaktir.
      </p>
      <small>* AC-01 10, 20 kW, AC-02 7, 11 kW, AC-03 22 kW, AC-04 9, 21 kW AC Soketlerdir</small>
      <small>** DC CCS-01 30, 40 kW, DC CCS-02 60, 120, 180 kW, DC CCS-03 59, 79 kW, DC CCS-04 29 kW DC Soketlerdir</small>
    `;

    const parsed = parseSolarsarjPricingFromRenderedContent(rendered);
    expect(parsed.warnings).toEqual([]);
    expect(parsed.lines).toHaveLength(8);

    const ac01 = parsed.lines.find((line) => line.tariffCode === "AC-01");
    expect(ac01).toMatchObject({
      categoryName: "AC Soket",
      connectorType: "ac",
      unitPriceTlPerKwh: 8.69,
      powerKwMin: 10,
      powerKwMax: 20,
    });

    const dc02 = parsed.lines.find((line) => line.tariffCode === "DC CCS-02");
    expect(dc02).toMatchObject({
      categoryName: "DC Soket",
      connectorType: "dc",
      unitPriceTlPerKwh: 15.49,
      powerKwMin: 60,
      powerKwMax: 180,
    });

    expect(parsed.policy.clauses.prereq?.text).toContain("işlem başına 950 TL'lik bir tutar");
    expect(parsed.policy.clauses.prereq?.attributes).toMatchObject({ guest_deposit_tl: 950 });
    expect(parsed.policy.clauses.penalty?.text).toContain("15 dakika sonrası");
    expect(parsed.policy.clauses.penalty?.text).toContain("her dakika başına 7 TL bedel");
    expect(parsed.policy.clauses.penalty?.attributes).toMatchObject({
      idle_grace_minutes: 15,
      idle_fee_tl_per_minute: 7,
    });
    expect(parsed.policy.clauses.guest_pricing?.attributes).toMatchObject({
      guest_deposit_tl: 950,
      guest_tariff_tl_per_kwh: null,
    });
    expect(parsed.policy.clauses.idle_parking?.attributes).toMatchObject({
      idle_grace_minutes: 15,
      idle_fee_tl_per_minute: 7,
    });
    expect(parsed.notes).toContain("guest_deposit_tl:950");
    expect(parsed.notes).toContain("idle_fee_tl_per_min:7");
    expect(parsed.notes).toContain("idle_grace_minutes:15");
  });
});
