type CatalogLogAttributes = Record<string, unknown>;

function redactCatalogError(raw: string): string {
  return raw
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:)[^\s@/]+@/gi, "$1[REDACTED]@")
    .replace(/\b(password|token|secret)=([^\s&]+)/gi, "$1=[REDACTED]");
}

export function catalogErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return redactCatalogError(message);
}

function write(level: "info" | "warn" | "error", attributes: CatalogLogAttributes, message: string): void {
  console[level](JSON.stringify({ domain: "catalog", ...attributes, msg: message }));
}

export const catalogLogger = {
  info(attributes: CatalogLogAttributes, message: string): void {
    write("info", attributes, message);
  },
  warn(attributes: CatalogLogAttributes, message: string): void {
    write("warn", attributes, message);
  },
  error(attributes: CatalogLogAttributes, message: string): void {
    write("error", attributes, message);
  },
};
