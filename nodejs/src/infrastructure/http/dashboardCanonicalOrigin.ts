import type { RequestHandler } from "express";

type DashboardRedirectInput = {
  hostname: string;
  originalUrl: string;
  appPort: number;
  publicBaseUrl?: string;
};

function isDashboardPath(originalUrl: string): boolean {
  const path = originalUrl.split(/[?#]/, 1)[0];
  return path === "/dashboard"
    || path.startsWith("/dashboard/")
    || path === "/api/dashboard"
    || path.startsWith("/api/dashboard/");
}

function resolveCanonicalOrigin(appPort: number, publicBaseUrl?: string): string {
  const rawPublic = String(publicBaseUrl || "").trim();
  if (rawPublic) {
    try {
      const parsed = new URL(rawPublic);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        return parsed.origin;
      }
    } catch {
      // fall through to env-derived fallback // 12f-allow: comment describing fallback
    }
  }
  return `http://localhost:${appPort}`; // 12f-allow: local WebAuthn RP domain fallback from HOST_PORT
}

export function canonicalDashboardRedirectUrl(input: DashboardRedirectInput): string | null {
  const hostname = String(input.hostname || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  const originalUrl = String(input.originalUrl || "");
  const appPort = Number(input.appPort);

  if (hostname !== "127.0.0.1" && hostname !== "::1") return null;
  if (!Number.isInteger(appPort) || appPort < 1 || appPort > 65_535) return null;
  if (!originalUrl.startsWith("/") || /[\r\n]/.test(originalUrl) || !isDashboardPath(originalUrl)) return null;

  return new URL(originalUrl, resolveCanonicalOrigin(appPort, input.publicBaseUrl)).toString();
}

export function createDashboardCanonicalOriginMiddleware(appPort: number, publicBaseUrl?: string): RequestHandler {
  return (request, reply, next) => {
    const redirectUrl = canonicalDashboardRedirectUrl({
      hostname: request.hostname,
      originalUrl: request.originalUrl,
      appPort,
      publicBaseUrl,
    });
    if (!redirectUrl) {
      next();
      return;
    }
    reply.setHeader("Cache-Control", "no-store");
    reply.redirect(307, redirectUrl);
  };
}
