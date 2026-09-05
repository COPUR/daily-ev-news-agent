import crypto from "node:crypto";

export type ValidatedLlmPrincipal = {
  issuer: string;
  clientId: string;
  subject: string;
  tenantId?: string | null;
};

export const LOCAL_LLM_SINGLE_OPERATOR_OWNER_ID = "local:v1:operator";

function boundedIdentityPart(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new Error(`${label} is required for Local LLM ownership`);
  }
  const normalized = value.trim();
  if (!normalized || normalized.length > 512 || /[\u0000-\u001f\u007f]/.test(normalized)) {
    throw new Error(`${label} is invalid for Local LLM ownership`);
  }
  return normalized;
}

/**
 * Converts an already validated OAuth principal into a stable, opaque storage
 * partition. Length-prefixed JSON avoids delimiter collisions, while hashing
 * keeps token subject/client identifiers out of persisted documents and API
 * responses. The issuer is part of the identity so subjects from different
 * authorization servers cannot share a partition.
 */
export function deriveLocalLlmOwnerId(principal: ValidatedLlmPrincipal): string {
  const issuer = boundedIdentityPart(principal.issuer, "issuer").replace(/\/+$/, "");
  if (!issuer) throw new Error("issuer is invalid for Local LLM ownership");
  const clientId = boundedIdentityPart(principal.clientId, "clientId");
  const subject = boundedIdentityPart(principal.subject, "subject");
  const tenantId = principal.tenantId == null || principal.tenantId === ""
    ? null
    : boundedIdentityPart(principal.tenantId, "tenantId");
  const digest = crypto
    .createHash("sha256")
    .update(JSON.stringify([issuer, tenantId, clientId, subject]), "utf8")
    .digest("base64url");
  return `oauth:v1:${digest}`;
}
