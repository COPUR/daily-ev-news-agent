import axios from "axios";
import { redactSensitive } from "./redact.js";

export function formatError(error: unknown): string {
  // Never stringify entire axios errors (they may include request config/headers in some environments).
  if (axios.isAxiosError(error)) {
    const status = error.response?.status;
    const statusText = error.response?.statusText;
    const method = String(error.config?.method ?? "GET").toUpperCase();
    const url = error.config?.url ? String(error.config.url) : "unknown_url";
    const msg = status
      ? `${method} ${url} -> ${status}${statusText ? ` ${statusText}` : ""}`
      : `${method} ${url} -> request_failed`;
    return String(redactSensitive(`${msg}: ${error.message}`));
  }

  if (error instanceof Error) {
    return String(redactSensitive(error.message));
  }

  return String(redactSensitive(String(error)));
}

