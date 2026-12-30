import fs from "node:fs";
import path from "node:path";
import express from "express";
import request from "supertest";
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

  it("bounds the in-memory compliance audit buffer and handles fallback collection names", async () => {
    const { logger } = await import("../src/utils/logger.js");
    const infoSpy = vi.spyOn(logger, "info").mockImplementation((() => undefined) as any);
    try {
      const postHooks: Array<{ hook: string; fn: Function }> = [];
      complianceAuditPlugin({ post: (hook: string, fn: Function) => postHooks.push({ hook, fn }) } as any);

      postHooks[1].fn.call({ model: { collection: { name: "sources" } } });
      postHooks[2].fn.call({});
      for (let i = 0; i < 505; i += 1) {
        logUnauthorizedAccess({
          action: `GET /probe/${i}`,
          statusCode: 401,
          reason: "missing_token",
        });
      }

      const events = getComplianceAuditBuffer();
      expect(events.length).toBe(500);
      expect(events.at(-1)?.actor).toBe("anonymous");
      expect(events.at(-1)?.tenantId).toBeNull();
    } finally {
      infoSpy.mockRestore();
    }
  });

  it("registers the global compliance audit plugin on mongoose when models initialize", async () => {
    const mongooseMod = await import("mongoose");
    await import("../src/infrastructure/mongodb/models.js");
    const registeredPlugins = ((mongooseMod.default as any).plugins || []) as Array<[Function, unknown]>;
    expect(registeredPlugins.some(([fn]) => fn === complianceAuditPlugin)).toBe(true);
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

    await expect(
      runWithVerifiedTenantContext(
        makeReq({ auth: { tenant_id: "tenant-throw" } }),
        makeReply(),
        async () => {
          expect(getCurrentTenantId()).toBe("tenant-throw");
          throw new Error("handler_boom");
        },
      ),
    ).rejects.toThrow("handler_boom");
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

  it("isolates tenant context across concurrent requests without leaking global fallback state", async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let observedAfterSecondCleared: string | null = null;

    const first = runWithVerifiedTenantContext(
      makeReq({ auth: { tenant_id: "tenant-first" } }),
      makeReply(),
      async () => {
        await firstGate;
        observedAfterSecondCleared = getCurrentTenantId();
      },
    );

    // Must not leak tenant-first into unrelated execution contexts outside AsyncLocalStorage
    expect(getCurrentTenantId()).toBeNull();

    const second = runWithVerifiedTenantContext(
      makeReq({ auth: { tenant_id: "tenant-second" } }),
      makeReply(),
      async () => {
        expect(getCurrentTenantId()).toBe("tenant-second");
      },
    );

    await second;
    expect(getCurrentTenantId()).toBeNull();
    releaseFirst();
    await first;
    expect(observedAfterSecondCleared).toBe("tenant-first");
    expect(getCurrentTenantId()).toBeNull();
  });

  it("enforces verified tenant context on CPO pricing routes and rejects non-member X-Tenant-Id with 403", async () => {
    const { cpoPricingEngineService } = await import("../src/services/cpoPricingEngine/service.js");
    const listSpy = vi.spyOn(cpoPricingEngineService, "listSourceConfigs").mockResolvedValue([] as any);
    const planSpy = vi.spyOn(cpoPricingEngineService, "buildPipelinePlan").mockResolvedValue({
      tenants: [],
      totalSources: 0,
    } as any);
    const latestSpy = vi.spyOn(cpoPricingEngineService, "buildLatestResults").mockResolvedValue([] as any);

    try {
      const { createCpoPricingEngineRouter } = await import("../src/routes/cpoPricingEngine.js");
      const app = express();
      app.use((req, _res, next) => {
        if (req.header("x-test-principal") === "signed") {
          (req as any).auth = { tenant_id: "tenant-signed" };
        } else if (req.header("x-test-principal") === "member") {
          (req as any).auth = { provider: "keycloak", subject_id: "sub-7", tenants: ["tenant-member"] };
        }
        next();
      });
      app.use(createCpoPricingEngineRouter());

      const denied = await request(app)
        .get("/source-configs")
        .set("X-Tenant-Id", "tenant-other")
        .set("x-test-principal", "member");
      expect(denied.status).toBe(403);
      expect(getComplianceAuditBuffer().some((e) => e.reason === "tenant_membership_denied")).toBe(true);

      const signedRes = await request(app)
        .get("/source-configs?tenantId=spoofed-query")
        .set("x-test-principal", "signed");
      expect(signedRes.status).toBe(200);
      expect(listSpy).toHaveBeenCalledWith({ tenantId: "tenant-signed", includeDisabled: true });

      const malformedPlan = await request(app)
        .get("/pipeline/sources/plan")
        .set("X-Tenant-Id", "../bad");
      expect(malformedPlan.status).toBe(403);

      const memberLatest = await request(app)
        .get("/results/latest")
        .set("X-Tenant-Id", "tenant-member")
        .set("x-test-principal", "member");
      expect(memberLatest.status).toBe(200);
      expect(latestSpy).toHaveBeenCalledWith({
        tenantId: "tenant-member",
        cpoKeys: [],
        includeDisabled: true,
      });
      expect(planSpy).not.toHaveBeenCalled();
    } finally {
      listSpy.mockRestore();
      planSpy.mockRestore();
      latestSpy.mockRestore();
    }
  });
});

describe("RULE-K8S-01 distroless runtime & shell-free healthcheck contract", () => {
  it("pins a multi-arch shell-free distroless Node 24 runtime with /nodejs/bin on PATH and non-root USER 1000:1000", () => {
    const repoRoot = path.resolve(process.cwd(), "..");
    const dockerfile = fs.readFileSync(path.join(repoRoot, "nodejs", "Dockerfile"), "utf8");
    expect(dockerfile).toMatch(
      /^FROM gcr\.io\/distroless\/nodejs24-debian13:nonroot@sha256:[a-f0-9]{64}$/m,
    );
    expect(dockerfile).toMatch(/^ENV PATH="\/nodejs\/bin:/m);
    expect(dockerfile).toMatch(/^USER 1000:1000$/m);
    expect(dockerfile).toMatch(/^CMD \["dist\/server\.js"\]$/m);
  });

  it("uses exec-form CMD healthcheck in docker-compose.prod.yml for shell-free distroless compatibility", () => {
    const repoRoot = path.resolve(process.cwd(), "..");
    const prodCompose = fs.readFileSync(path.join(repoRoot, "docker-compose.prod.yml"), "utf8");
    expect(prodCompose).not.toContain("CMD-SHELL");
    expect(prodCompose).toMatch(/^\s*- CMD\s*$/m);
    expect(prodCompose).toMatch(/^\s*- node\s*$/m);
  });
});
