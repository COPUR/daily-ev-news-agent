import { findSensitivePaths, redactSensitive } from "../../utils/redact.js";

export function redactHttpResponseEvidence(value: unknown): unknown {
  return redactSensitive(value);
}

export function findSensitivePathsEvidence(value: unknown): string[] {
  return findSensitivePaths(value);
}
