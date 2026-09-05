import type { Request } from "express";
import { logger } from "../../utils/logger.js";

/** Infrastructure adapter for bounded passkey route audit events. */
export function auditUnexpectedPasskeyRouteFailure(request: Request): void {
  logger.error(
    {
      requestId: String(request.headers["x-request-id"] || "").trim().slice(0, 128) || undefined,
      method: request.method,
      path: request.path.slice(0, 512),
      error: "[REDACTED]",
    },
    "passkey_route_unexpected_failure",
  );
}
