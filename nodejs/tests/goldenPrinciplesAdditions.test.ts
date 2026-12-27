import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearComplianceAuditBuffer,
  complianceAuditPlugin,
  getComplianceAuditBuffer,
  logUnauthorizedAccess,
  registerComplianceAuditPlugin,
} from "../src/infrastructure/mongodb/complianceAuditPlugin.js";
import {
  clearTenantContext,
  getCurrentTenantId,
  isValidTenantId,
  resolveVerifiedTenantId,
  runWithVerifiedTenantContext,
  verifyTenantMembership,
} from "../src/middleware/tenantContext.js";

function makeReq(opts: { header?: Record<string, string>; auth?: any; user?: any } = {}): any {
  const headers = opts.header || {};
  return {
    method: "GET",
    path: "/api/cpo-pricing-engine/source-configs",
    auth: opts.auth,
    user: opts.user,
    header: (name: string) => headers[name] ?? headers[name.toLowerCase()] ?? undefined,
  };
}

function makeReply(): any {
  const reply: any = {
    statusCode: 200,
    payload: null,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.payload = body;
      return this;
    },
  };
  return reply;
}

describe("RULE-SEC-10 complianceAuditPlugin", () => {
  beforeEach(() => {
    clearComplianceAuditBuffer();
  });

  it("registers global plugin and records mutation hooks", () => {
    const postHooks: Array<{ hook: string; fn: Function }> = [];
    const fakeSchema: any = {
      post: (hook: string, fn: Function) => postHooks.push({ hook, fn }),
    };
    const pluginSpy = vi.fn((fn: any) => fn(fakeSchema));
    registerComplianceAuditPlugin({ plugin: pluginSpy });
    expect(pluginSpy).toHaveBeenCalledWith(complianceAuditPlugin);
    expect(postHooks.length).toBeGreaterThanOrEqual(7);

    postHooks[0].fn.call({ constructor: { collection: { name: "articles" } } });
    const events = getComplianceAuditBuffer();
    expect(events.length).toBe(1);
    expect(events[0].category).toBe("data_mutation");
    expect(events[0].collection).toBe("articles");
  });

  it("logs unauthorized access events with status 401/403", () => {
    const evt = logUnauthorizedAccess({
      action: "GET /api/cpo-pricing-engine/source-configs",
      actor: "sub-1",
      tenantId: "tenant-x",
      statusCode: 403,
      reason: "tenant_membership_denied",
    });
    expect(evt.ruleId).toBe("RULE-SEC-10");
    expect(evt.statusCode).toBe(403);
    expect(getComplianceAuditBuffer().length).toBe(1);
  });
});

describe("RULE-SEC-11 tenantContext", () => {
  beforeEach(() => {
    clearComplianceAuditBuffer();
    clearTenantContext();
  });

  it("validates tenant id format and membership", () => {
    expect(isValidTenantId("tenant-ev-1")).toBe(true);
    expect(isValidTenantId("BAD TENANT!")).toBe(false);
    expect(verifyTenantMembership(undefined, "tenant-ev-1")).toBe(false);
    expect(
      verifyTenantMembership({ provider: "keycloak", subject_id: "u1", tenants: ["tenant-ev-1"] }, "tenant-ev-1"),
    ).toBe(true);
    expect(
      verifyTenantMembership({ provider: "keycloak", subject_id: "u1", tenants: ["tenant-ev-1"] }, "tenant-other"),
    ).toBe(false);
  });

  it("resolves signed IAM tenant_id claim and rejects malformed claim with 403", () => {
    const okRes = resolveVerifiedTenantId(makeReq({ auth: { tenant_id: "tenant-alpha" } }));
    expect(okRes).toEqual({ ok: true, tenantId: "tenant-alpha" });

    const badRes = resolveVerifiedTenantId(makeReq({ auth: { tenant_id: "INVALID!" } }));
    expect(badRes.ok).toBe(false);
    if (!badRes.ok) expect(badRes.status).toBe(403);
  });

  it("enforces X-Tenant-Id membership and rejects malformed or non-member with 403", () => {
    const memberReq = makeReq({
      header: { "X-Tenant-Id": "tenant-beta" },
      auth: { provider: "keycloak", subject_id: "u2", tenants: ["tenant-beta"] },
    });
    expect(resolveVerifiedTenantId(memberReq)).toEqual({ ok: true, tenantId: "tenant-beta" });

    const badHeader = resolveVerifiedTenantId(makeReq({ header: { "X-Tenant-Id": "../etc" } }));
    expect(badHeader.ok).toBe(false);

    const nonMember = resolveVerifiedTenantId(
      makeReq({
        header: { "X-Tenant-Id": "tenant-secret" },
        auth: { provider: "keycloak", subject_id: "u2", tenants: ["tenant-beta"] },
      }),
    );
    expect(nonMember.ok).toBe(false);
    expect(getComplianceAuditBuffer().some((e) => e.reason === "tenant_membership_denied")).toBe(true);
  });

  it("runs handler with tenant context and always clears it in finally", async () => {
    const reply = makeReply();
    let seenTenant: string | null = null;
    await runWithVerifiedTenantContext(
      makeReq({ auth: { tenant_id: "tenant-gamma" } }),
      reply,
      async (tenantId) => {
        seenTenant = getCurrentTenantId();
        expect(tenantId).toBe("tenant-gamma");
      },
    );
    expect(seenTenant).toBe("tenant-gamma");
    expect(getCurrentTenantId()).toBeNull();

    const forbiddenReply = makeReply();
    await runWithVerifiedTenantContext(
      makeReq({ header: { "X-Tenant-Id": "tenant-unauth" } }),
      forbiddenReply,
      async () => {
        throw new Error("should not execute");
      },
    );
    expect(forbiddenReply.statusCode).toBe(403);
  });
});
