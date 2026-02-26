type SanitizeOptions = {
  sensitiveHeaderPattern?: RegExp;
};

export type CatalogSanitizeResult = {
  sanitizedCsv: string;
  removedHeaders: string[];
  keptHeaders: string[];
  rowCount: number;
  removedColumnCount: number;
};

const DEFAULT_SENSITIVE_HEADER_PATTERN =
  /\b(email|e-?posta|mail|phone|telefon|address|contact|tax|vergi)\b|adres/i;

function parseCsvRows(csvRaw: string): string[][] {
  const rows: string[][] = [];
  let currentRow: string[] = [];
  let current = "";
  let inQuotes = false;
  const text = String(csvRaw || "").replace(/^\uFEFF/, "");

  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (char === "\"") {
      const next = text[i + 1];
      if (inQuotes && next === "\"") {
        current += "\"";
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }

    if (char === "," && !inQuotes) {
      currentRow.push(current);
      current = "";
      continue;
    }

    if ((char === "\n" || char === "\r") && !inQuotes) {
      if (char === "\r" && text[i + 1] === "\n") {
        i += 1;
      }
      currentRow.push(current);
      rows.push(currentRow);
      currentRow = [];
      current = "";
      continue;
    }

    current += char;
  }

  if (current.length > 0 || currentRow.length > 0) {
    currentRow.push(current);
    rows.push(currentRow);
  }

  return rows.filter((row) => row.some((item) => String(item || "").trim().length > 0));
}

function encodeCsvCell(value: string): string {
  const text = String(value ?? "");
  const needsQuotes = text.includes(",") || text.includes("\n") || text.includes("\r") || text.includes("\"");
  if (!needsQuotes) return text;
  return `"${text.replace(/"/g, "\"\"")}"`;
}

function encodeCsvRows(rows: string[][]): string {
  return `${rows.map((row) => row.map((cell) => encodeCsvCell(cell)).join(",")).join("\n")}\n`;
}

export function sanitizeCpoCatalogCsv(csvRaw: string, options: SanitizeOptions = {}): CatalogSanitizeResult {
  const sensitiveHeaderPattern = options.sensitiveHeaderPattern || DEFAULT_SENSITIVE_HEADER_PATTERN;
  const rows = parseCsvRows(csvRaw);
  if (!rows.length) {
    return {
      sanitizedCsv: "",
      removedHeaders: [],
      keptHeaders: [],
      rowCount: 0,
      removedColumnCount: 0,
    };
  }

  const header = rows[0];
  const keepIndexes: number[] = [];
  const removedHeaders: string[] = [];
  const keptHeaders: string[] = [];

  for (let index = 0; index < header.length; index += 1) {
    const column = String(header[index] || "").trim();
    if (!column) continue;
    if (sensitiveHeaderPattern.test(column)) {
      removedHeaders.push(column);
      continue;
    }
    keepIndexes.push(index);
    keptHeaders.push(column);
  }

  const sanitizedRows = rows.map((row) => keepIndexes.map((index) => String(row[index] || "")));
  return {
    sanitizedCsv: encodeCsvRows(sanitizedRows),
    removedHeaders,
    keptHeaders,
    rowCount: Math.max(0, sanitizedRows.length - 1),
    removedColumnCount: removedHeaders.length,
  };
}
