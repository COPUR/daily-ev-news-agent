import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseGenericCpoPricingFromHtml } from "../src/services/cpoPricing/generic.js";
import { listKnownCpoParserKeys } from "../src/services/cpoPricing/known.js";

type FixtureProfile = {
  cpoKey: string;
  acPrice: number;
  dcPrice: number;
  guestDeposit: number;
  idleGraceMinutes: number;
  idleFeePerMinute: number;
};

const fixturePath = path.resolve(process.cwd(), "tests/fixtures/cpo/officialProfileContracts.v1.json");
const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as {
  version: number;
  profiles: FixtureProfile[];
};
const enablement = JSON.parse(readFileSync(
  path.resolve(process.cwd(), "config/cpo-scraper-enablement.json"),
  "utf8",
)) as { enabledCpoKeys: string[] };

function fixtureHtml(profile: FixtureProfile): string {
  const decimal = (value: number) => value.toFixed(2).replace(".", ",");
  return `
    <table data-cpo="${profile.cpoKey}">
      <tr><th>Tarife</th><th>Birim fiyat</th></tr>
      <tr><td>AC-01 22 kW</td><td>${decimal(profile.acPrice)} TL/kWh</td></tr>
      <tr><td>DC CCS-01 180 kW</td><td>${decimal(profile.dcPrice)} TL/kWh</td></tr>
    </table>
    <p>Misafir kullanıcılar işlem başına ${profile.guestDeposit} TL tahsil edilir.</p>
    <p>${profile.idleGraceMinutes} dakika sonrasında her dakika başına ${profile.idleFeePerMinute} TL uygulanır.</p>
    <p>Rezervasyon kullanılmazsa DC için 200 TL, AC için 50 TL uygulanır.</p>
  `;
}

describe("enabled official CPO profile fixtures", () => {
  it("covers every enabled official profile exactly once", () => {
    const dedicatedParserKeys = ["solarsarj", "zes"];
    const fixtureKeys = fixture.profiles.map((profile) => profile.cpoKey);
    expect(new Set(fixtureKeys).size).toBe(fixtureKeys.length);
    expect([...fixtureKeys, ...dedicatedParserKeys].sort())
      .toEqual([...enablement.enabledCpoKeys].sort());
    expect(fixtureKeys.sort()).toEqual(listKnownCpoParserKeys());
  });

  it.each(fixture.profiles)("extracts AC/DC and fee policy for $cpoKey", (profile) => {
    const parsed = parseGenericCpoPricingFromHtml(fixtureHtml(profile));
    expect(parsed.warnings).toEqual([]);
    expect(parsed.lines.find((line) => line.tariffCode === "AC-01")).toMatchObject({
      connectorType: "ac",
      unitPriceTlPerKwh: profile.acPrice,
    });
    expect(parsed.lines.find((line) => line.tariffCode.includes("DC CCS-01"))).toMatchObject({
      connectorType: "dc",
      unitPriceTlPerKwh: profile.dcPrice,
    });
    expect(parsed.policy.clauses.guest_pricing?.attributes).toMatchObject({
      guest_deposit_tl: profile.guestDeposit,
    });
    expect(parsed.policy.clauses.idle_parking?.attributes).toMatchObject({
      idle_grace_minutes: profile.idleGraceMinutes,
      idle_fee_tl_per_minute: profile.idleFeePerMinute,
    });
    expect(parsed.policy.clauses.reservation_no_show?.attributes).toMatchObject({
      reservation_no_show_dc_tl: 200,
      reservation_no_show_ac_tl: 50,
    });
  });
});
