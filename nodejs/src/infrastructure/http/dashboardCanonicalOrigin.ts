import type { RequestHandler } from "express";

type DashboardRedirectInput = {
  hostname: string;
  originalUrl: string;
  appPort: number;
};

function isDashboardPath(originalUrl: string): boolean {
  const path = originalUrl.split(/[?#]/, 1)[0];
  return path === "/dashboard"
    || path.startsWith("/dashboard/")
    || path === "/api/dashboard"
    || path.startsWith("/api/dashboard/");
}

export function canonicalDashboardRedirectUrl(input: DashboardRedirectInput): string | null {
  const hostname = String(input.hostname || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  const originalUrl = String(input.originalUrl || "");
  const appPort = Number(input.appPort);

  if (hostname !== "127.0.0.1" && hostname !== "::1") return null;
  if (!Number.isInteger(appPort) || appPort < 1 || appPort > 65_535) return null;
  if (!originalUrl.startsWith("/") || /[\r\n]/.test(originalUrl) || !isDashboardPath(originalUrl)) return null;

  return new URL(originalUrl, `http://localhost:${appPort}`).toString();
}

export function createDashboardCanonicalOriginMiddleware(appPort: number): RequestHandler {
  return (request, reply, next) => {
    const redirectUrl = canonicalDashboardRedirectUrl({
      hostname: request.hostname,
      originalUrl: request.originalUrl,
      appPort,
    });
    if (!redirectUrl) {
      next();
      return;
    }
    reply.setHeader("Cache-Control", "no-store");
    reply.redirect(307, redirectUrl);
  };
}
