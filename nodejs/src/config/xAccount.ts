export const DEFAULT_EXPECTED_X_USERNAME = "ev_news_editorial";

export function normalizeExpectedXUsername(raw: unknown): string {
  const normalized = String(raw ?? "")
    .trim()
    .replace(/^@+/, "")
    .toLowerCase();
  return normalized || DEFAULT_EXPECTED_X_USERNAME;
}

export function resolveExpectedXUsername(): string {
  return normalizeExpectedXUsername(process.env.EXPECTED_X_USERNAME || DEFAULT_EXPECTED_X_USERNAME);
}
