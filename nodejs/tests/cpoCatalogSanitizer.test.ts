import { describe, expect, it } from "vitest";
import { sanitizeCpoCatalogCsv } from "../src/services/cpoPricingEngine/catalogSanitizer.js";

describe("sanitizeCpoCatalogCsv", () => {
  it("removes sensitive contact/tax columns and keeps required catalog columns", () => {
    const rawCsv = [
      "Lisans Durumu,Lisans No,Unvan,Vergi No,Kayıtlı e-Posta,İletişim Adresi,Telefon,Tescilli Markalar",
      "Yürürlükte,SH/1,ACME ENERJI,1234567890,acme@example.com,ADDR,+90 555 111 22 33,ACME",
    ].join("\n");

    const result = sanitizeCpoCatalogCsv(rawCsv);
    expect(result.removedHeaders).toEqual(["Vergi No", "Kayıtlı e-Posta", "İletişim Adresi", "Telefon"]);
    expect(result.keptHeaders).toEqual(["Lisans Durumu", "Lisans No", "Unvan", "Tescilli Markalar"]);
    expect(result.rowCount).toBe(1);
    expect(result.removedColumnCount).toBe(4);
    expect(result.sanitizedCsv).toContain("Lisans Durumu,Lisans No,Unvan,Tescilli Markalar");
    expect(result.sanitizedCsv).not.toContain("Vergi No");
    expect(result.sanitizedCsv).not.toContain("e-Posta");
  });

  it("preserves quoting for cells with commas", () => {
    const rawCsv = [
      "Lisans Durumu,Unvan,Tescilli Markalar,İletişim Adresi",
      "Yürürlükte,\"ACME, A.Ş.\",\"ACME,FAST\",ISTANBUL",
    ].join("\n");

    const result = sanitizeCpoCatalogCsv(rawCsv);
    expect(result.keptHeaders).toEqual(["Lisans Durumu", "Unvan", "Tescilli Markalar"]);
    expect(result.sanitizedCsv).toContain("\"ACME, A.Ş.\"");
    expect(result.sanitizedCsv).toContain("\"ACME,FAST\"");
  });
});
