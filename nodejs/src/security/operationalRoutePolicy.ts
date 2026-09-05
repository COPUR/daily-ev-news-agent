const PROTECTED_OPERATIONAL_PATHS = new Set([
  "/health/verbose",
  "/metrics",
]);

function normalizedPath(rawPath: string): string {
  const withoutQuery = String(rawPath || "").trim().split("?", 1)[0] || "/";
  const withLeadingSlash = withoutQuery.startsWith("/") ? withoutQuery : `/${withoutQuery}`;
  const withoutTrailingSlash = withLeadingSlash.length > 1
    ? withLeadingSlash.replace(/\/+$/, "")
    : withLeadingSlash;
  const lower = withoutTrailingSlash.toLowerCase();
  return lower === "/api" ? "/" : lower.startsWith("/api/") ? lower.slice(4) : lower;
}
export function unsafeOperationalOAuthBypassPaths(bypassPaths: string[]): string[] {
  return [...new Set((Array.isArray(bypassPaths) ? bypassPaths : [])
    .map(normalizedPath)
    .filter((pathName) => PROTECTED_OPERATIONAL_PATHS.has(pathName)))]
    .sort((left, right) => left.localeCompare(right));
}

export function assertOperationalRoutesProtected(config: {
  nodeEnv: string;
  oauthDpopEnabled: boolean;
  bypassPaths: string[];
}): void {
  if (config.nodeEnv !== "production" && !config.oauthDpopEnabled) return;
  const unsafe = unsafeOperationalOAuthBypassPaths(config.bypassPaths);
  if (unsafe.length > 0) {
    throw new Error(
      `Operational OAuth bypass configuration rejected: ${unsafe.join(", ")} must remain behind DPoP and route-scope authorization`,
    );
  }
}
