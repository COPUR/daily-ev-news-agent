import { redactSensitive } from "../../utils/redact.js";

export function redactHttpResponseEvidence(value: unknown): unknown {
  return redactSensitive(value);
}
