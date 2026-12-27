/**
 * RULE-SEC-11: Fail-Closed Tenant Resolution Middleware & Context Management.
 * Resolves tenant identity from signed IAM `tenant_id` claim when present;
 * otherwise accepts `X-Tenant-Id` only after verifying active membership of
 * (provider, subject_id) in that tenant. Rejects malformed tenant IDs and
 * non-members with HTTP 403 and always clears context in `finally`.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { Request, Response } from "express";
import { logUnauthorizedAccess } from "../infrastructure/mongodb/complianceAuditPlugin.js";

const TENANT_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{1,62}$/;

export interface TenantPrincipal {
  provider?: string;
  subject_id?: string;
  tenant_id?: string;
  tenants?: string[];
}

export interface TenantContextState {
  tenantId: string | null;
}

const tenantStorage = new AsyncLocalStorage<TenantContextState>();
let activeFallbackTenantId: string | null = null;

export function getCurrentTenantId(): string | null {
  return tenantStorage.getStore()?.tenantId ?? activeFallbackTenantId;
}

export function clearTenantContext(): void {
  const store = tenantStorage.getStore();
  if (store) {
    store.tenantId = null;
  }
  activeFallbackTenantId = null;
}

export function isValidTenantId(value: string): boolean {
  return TENANT_ID_PATTERN.test(value);
}

export function verifyTenantMembership(principal: TenantPrincipal | undefined, tenantId: string): boolean {
  if (!principal || !principal.provider || !principal.subject_id) {
    return false;
  }
  const allowed = Array.isArray(principal.tenants) ? principal.tenants : [];
  return allowed.includes(tenantId);
}

export function resolveVerifiedTenantId(request: Request): { ok: true; tenantId: string | null } | { ok: false; status: 403; detail: string } {
  const principal = ((request as any).auth || (request as any).user) as TenantPrincipal | undefined;
  const signedClaim = typeof principal?.tenant_id === "string" ? principal.tenant_id.trim() : "";

  if (signedClaim) {
    if (!isValidTenantId(signedClaim)) {
      logUnauthorizedAccess({
        action: `${request.method} ${request.path}`,
        actor: principal?.subject_id,
        tenantId: signedClaim,
        statusCode: 403,
        reason: "malformed_signed_tenant_id",
      });
      return { ok: false, status: 403, detail: "Malformed tenant_id claim." };
    }
    return { ok: true, tenantId: signedClaim };
  }

  const headerRaw = request.header("X-Tenant-Id") || request.header("x-tenant-id") || "";
  const headerTenant = headerRaw.trim();
  if (!headerTenant) {
    return { ok: true, tenantId: null };
  }

  if (!isValidTenantId(headerTenant)) {
    logUnauthorizedAccess({
      action: `${request.method} ${request.path}`,
      actor: principal?.subject_id,
      tenantId: headerTenant,
      statusCode: 403,
      reason: "malformed_x_tenant_id",
    });
    return { ok: false, status: 403, detail: "Malformed X-Tenant-Id header." };
  }

  if (!verifyTenantMembership(principal, headerTenant)) {
    logUnauthorizedAccess({
      action: `${request.method} ${request.path}`,
      actor: principal?.subject_id,
      tenantId: headerTenant,
      statusCode: 403,
      reason: "tenant_membership_denied",
    });
    return { ok: false, status: 403, detail: "Forbidden: caller is not an active member of the requested tenant." };
  }

  return { ok: true, tenantId: headerTenant };
}

export async function runWithVerifiedTenantContext(
  request: Request,
  reply: Response,
  handler: (tenantId: string | null) => Promise<void>,
): Promise<void> {
  const resolution = resolveVerifiedTenantId(request);
  if (!resolution.ok) {
    reply.status(resolution.status).json({ detail: resolution.detail });
    return;
  }

  const state: TenantContextState = { tenantId: resolution.tenantId };
  await tenantStorage.run(state, async () => {
    activeFallbackTenantId = resolution.tenantId;
    try {
      await handler(resolution.tenantId);
    } finally {
      clearTenantContext();
    }
  });
}
