const PRIVATE_EPDK_QUERY_KEYS = new Set(["at", "filter", "latitude", "longitude"]);

export function isEpdkRequestPath(pathname: string): boolean {
  return pathname === "/epdk"
    || pathname.startsWith("/epdk/")
    || pathname === "/api/epdk"
    || pathname.startsWith("/api/epdk/");
}

/** Keep exact user coordinates and search preferences out of verbose request logs. */
export function redactEpdkRequestQuery(pathname: string, query: unknown): unknown {
  if (!isEpdkRequestPath(pathname)) return query;
  if (!query || typeof query !== "object" || Array.isArray(query)) return "[REDACTED]";
  return Object.fromEntries(Object.entries(query).map(([key, value]) => [
    key,
    PRIVATE_EPDK_QUERY_KEYS.has(key.toLowerCase()) ? "[REDACTED]" : value,
  ]));
}
