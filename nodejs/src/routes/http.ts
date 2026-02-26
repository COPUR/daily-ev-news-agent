import type { Response } from "express";
import { parseJson, stringifyJson } from "../utils/json.js";
import { findSensitivePaths, redactSensitive } from "../utils/redact.js";

export function httpError(error: unknown) {
  const message = String(redactSensitive(String(error instanceof Error ? error.message : error)));
  const statusCode = Number((error as { statusCode?: number } | null | undefined)?.statusCode || 0);
  const code = String((error as { code?: string } | null | undefined)?.code || "").trim() || null;
  if (statusCode >= 400 && statusCode <= 599) {
    return { statusCode, message, code };
  }
  const lower = message.toLowerCase();
  const fallbackStatus = lower.includes("not found") ? 404 : 400;
  return { statusCode: fallbackStatus, message, code };
}

export function createApiError(statusCode: number, message: string, code?: string) {
  const error = new Error(message) as Error & { statusCode?: number; code?: string };
  error.statusCode = statusCode;
  if (code) error.code = code;
  return error;
}

export function sendError(reply: Response, error: unknown) {
  const e = httpError(error);
  if (e.statusCode === 401) {
    reply.setHeader("WWW-Authenticate", 'Bearer realm="internal-api"');
  }
  if (e.statusCode === 429) {
    const retryAfterMatch = /retry in\s+(\d+)s/i.exec(e.message);
    if (retryAfterMatch?.[1]) {
      reply.setHeader("Retry-After", retryAfterMatch[1]);
    }
  }
  return reply.status(e.statusCode).json({
    detail: e.message,
    ...(e.code ? { code: e.code } : {}),
  });
}

export function parseBooleanQuery(value: unknown): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  const raw = String(value).trim().toLowerCase();
  if (!raw) return undefined;
  if (["1", "true", "yes", "on"].includes(raw)) return true;
  if (["0", "false", "no", "off"].includes(raw)) return false;
  return undefined;
}

export { findSensitivePaths, parseJson, redactSensitive, stringifyJson };
