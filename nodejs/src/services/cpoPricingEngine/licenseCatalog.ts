type EpdkBrand = {
  markaAdi?: unknown;
};

type EpdkLicenseRow = {
  lisansNo?: unknown;
  lisansDurumu?: unknown;
  lisansSahibiUnvani?: unknown;
  il?: unknown;
  ilce?: unknown;
  baslangicTarihi?: unknown;
  bitisTarihi?: unknown;
  markalar?: unknown;
};

type EpdkLicensePayload = {
  statusCode?: unknown;
  numRows?: unknown;
  data?: unknown;
};

export type SanitizedCpoLicenseCatalog = {
  sanitizedCsv: string;
  rowCount: number;
  licenseNumbers: string[];
};

function normalizeText(value: unknown): string {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();
}

function isoDateOnly(value: unknown): string {
  const text = normalizeText(value);
  const match = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return "";
  return `${match[3]}.${match[2]}.${match[1]}`;
}

function encodeCsvCell(value: string): string {
  if (!/[",\r\n]/.test(value)) return value;
  return `"${value.replace(/"/g, '""')}"`;
}

function registeredBrands(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(
    value
      .map((item) => normalizeText((item as EpdkBrand | null)?.markaAdi))
      .filter(Boolean),
  )];
}

export function buildSanitizedCpoLicenseCatalog(payloadRaw: unknown): SanitizedCpoLicenseCatalog {
  if (!payloadRaw || typeof payloadRaw !== "object") {
    throw new Error("EPDK license response must be an object.");
  }
  const payload = payloadRaw as EpdkLicensePayload;
  if (Number(payload.statusCode) !== 200 || !Array.isArray(payload.data)) {
    throw new Error("EPDK license response is not successful.");
  }
  if (payload.data.length === 0) {
    throw new Error("EPDK active license response is empty.");
  }
  if (Number(payload.numRows) !== payload.data.length) {
    throw new Error("EPDK license response row count does not match its payload.");
  }

  const seenLicenseNumbers = new Set<string>();
  const rows = payload.data.map((itemRaw) => {
    const item = (itemRaw || {}) as EpdkLicenseRow;
    const licenseNumber = normalizeText(item.lisansNo);
    const status = normalizeText(item.lisansDurumu).toUpperCase();
    const legalName = normalizeText(item.lisansSahibiUnvani);
    if (!licenseNumber || !legalName) {
      throw new Error("EPDK license row is missing license number or legal name.");
    }
    if (status !== "ONAYLANDI") {
      throw new Error(`EPDK response contains a non-active license: ${licenseNumber}.`);
    }
    if (seenLicenseNumbers.has(licenseNumber)) {
      throw new Error(`EPDK response contains duplicate license authority: ${licenseNumber}.`);
    }
    seenLicenseNumbers.add(licenseNumber);
    return {
      licenseNumber,
      legalName,
      startDate: isoDateOnly(item.baslangicTarihi),
      endDate: isoDateOnly(item.bitisTarihi),
      district: normalizeText(item.ilce),
      province: normalizeText(item.il),
      brands: registeredBrands(item.markalar).join(", "),
    };
  }).sort((a, b) => {
    const dateDiff = b.startDate.split(".").reverse().join("-")
      .localeCompare(a.startDate.split(".").reverse().join("-"));
    return dateDiff || b.licenseNumber.localeCompare(a.licenseNumber, "tr");
  });

  const csvRows = [
    ["Lisans Durumu", "Lisans No", "Unvan", "Başlangıç Tarihi", "Bitiş Tarihi", "İlçe", "İl", "Tescilli Markalar"],
    ...rows.map((row) => [
      "Yürürlükte",
      row.licenseNumber,
      row.legalName,
      row.startDate,
      row.endDate,
      row.district,
      row.province,
      row.brands,
    ]),
  ];

  return {
    sanitizedCsv: `${csvRows.map((row) => row.map(encodeCsvCell).join(",")).join("\n")}\n`,
    rowCount: rows.length,
    licenseNumbers: rows.map((row) => row.licenseNumber),
  };
}
