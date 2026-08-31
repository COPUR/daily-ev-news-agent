import { describe, expect, it } from "vitest";
import { buildSanitizedCpoLicenseCatalog } from "../src/services/cpoPricingEngine/licenseCatalog.js";

function payload(data: unknown[]) {
  return { statusCode: 200, numRows: data.length, data };
}

const activeLicense = {
  lisansNo: "ŞH/14712/00225",
  lisansDurumu: "ONAYLANDI",
  lisansSahibiUnvani: "ASTOR ŞARJ ANONİM ŞİRKETİ",
  il: "ANKARA",
  ilce: "YENİMAHALLE",
  adres: "must not be persisted",
  vergiNo: "must not be persisted",
  baslangicTarihi: "2026-07-02T00:00:00Z",
  bitisTarihi: "2075-07-02T00:00:00Z",
  markalar: [{ markaAdi: "astorşarj" }, { markaAdi: "astorşarj" }],
};

describe("EPDK CPO license catalog", () => {
  it("produces a deterministic public-only active-license CSV", () => {
    const result = buildSanitizedCpoLicenseCatalog(payload([activeLicense]));

    expect(result.rowCount).toBe(1);
    expect(result.licenseNumbers).toEqual(["ŞH/14712/00225"]);
    expect(result.sanitizedCsv).toContain("Yürürlükte,ŞH/14712/00225,ASTOR ŞARJ ANONİM ŞİRKETİ");
    expect(result.sanitizedCsv).toContain("02.07.2026,02.07.2075,YENİMAHALLE,ANKARA,astorşarj");
    expect(result.sanitizedCsv).not.toContain("vergiNo");
    expect(result.sanitizedCsv).not.toContain("must not be persisted");
  });

  it("rejects duplicate license authorities", () => {
    expect(() => buildSanitizedCpoLicenseCatalog(payload([activeLicense, activeLicense])))
      .toThrow(/duplicate license authority/i);
  });

  it("rejects non-active and incomplete API responses", () => {
    expect(() => buildSanitizedCpoLicenseCatalog(payload([
      { ...activeLicense, lisansDurumu: "IPTAL_EDILDI" },
    ]))).toThrow(/non-active license/i);
    expect(() => buildSanitizedCpoLicenseCatalog({ statusCode: 200, numRows: 2, data: [activeLicense] }))
      .toThrow(/row count/i);
  });
});
