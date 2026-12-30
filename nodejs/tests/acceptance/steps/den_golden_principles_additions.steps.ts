import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Given, Then, When } from "@cucumber/cucumber";
import express from "express";
import request from "supertest";
import {
  clearComplianceAuditBuffer,
  complianceAuditPlugin,
  getComplianceAuditBuffer,
} from "../../../src/infrastructure/mongodb/complianceAuditPlugin.js";
import {
  clearTenantContext,
  getCurrentTenantId,
} from "../../../src/middleware/tenantContext.js";
import { createCpoPricingEngineRouter } from "../../../src/routes/cpoPricingEngine.js";
import type { DenAcceptanceWorld } from "../support/world.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..", "..", "..");

type GoldenPrinciplesWorldState = {
  adrText: string;
  authComposeText: string;
  malformedStatus: number;
  nonMemberStatus: number;
  contextAfterRequests: string | null;
  auditCategories: string[];
  auditReasons: string[];
};

const states = new WeakMap<DenAcceptanceWorld, GoldenPrinciplesWorldState>();

function getState(world: DenAcceptanceWorld): GoldenPrinciplesWorldState {
  const existing = states.get(world);
  if (existing) return existing;
  const created: GoldenPrinciplesWorldState = {
    adrText: "",
    authComposeText: "",
    malformedStatus: 0,
    nonMemberStatus: 0,
    contextAfterRequests: "uninitialized",
    auditCategories: [],
    auditReasons: [],
  };
  states.set(world, created);
  return created;
}

Given("app state is in MongoDB and Keycloak uses Postgres", function () {
  const state = getState(this as DenAcceptanceWorld);
  state.adrText = "";
  state.authComposeText = "";
});

When(/^docs\/adr\/ and docker-compose\.auth-ui\.yml are checked$/, function () {
  const state = getState(this as DenAcceptanceWorld);
  const adrDir = path.join(repoRoot, "docs", "adr");
  const adrFiles = fs.readdirSync(adrDir)
    .filter((entry) => entry.endsWith(".md"))
    .sort()
    .map((entry) => fs.readFileSync(path.join(adrDir, entry), "utf8"));
  state.adrText = adrFiles.join("\n");
  state.authComposeText = fs.readFileSync(path.join(repoRoot, "docker-compose.auth-ui.yml"), "utf8");
});

Then(/^RULE-DB-14 ADR, verify-full, and prepareThreshold=0\/max_prepared_statements are present$/, function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.match(state.adrText, /RULE-DB-14/);
  assert.match(state.adrText, /FORCE ROW LEVEL SECURITY/i);
  assert.match(state.adrText, /MongoDB/i);
  assert.match(state.authComposeText, /sslmode=verify-full/);
  assert.match(state.authComposeText, /prepareThreshold=0|max_prepared_statements/);
});

Given("a request with absent tenant_id and malformed or non-member X-Tenant-Id", function () {
  const state = getState(this as DenAcceptanceWorld);
  clearComplianceAuditBuffer();
  clearTenantContext();
  state.malformedStatus = 0;
  state.nonMemberStatus = 0;
  state.contextAfterRequests = "uninitialized";
  state.auditCategories = [];
  state.auditReasons = [];
});

When("calling CPO pricing endpoints or mutating domain records", async function () {
  const state = getState(this as DenAcceptanceWorld);
  const app = express();
  app.use((req, _res, next) => {
    (req as any).auth = {
      provider: "keycloak",
      subject_id: "bdd-subject-1",
      tenants: ["tenant-allowed"],
    };
    next();
  });
  app.use(createCpoPricingEngineRouter());

  const malformedResponse = await request(app)
    .get("/source-configs")
    .set("X-Tenant-Id", "../invalid");
  state.malformedStatus = malformedResponse.status;

  const nonMemberResponse = await request(app)
    .get("/pipeline/sources/plan")
    .set("X-Tenant-Id", "tenant-forbidden");
  state.nonMemberStatus = nonMemberResponse.status;

  const postHooks: Array<{ hook: string; fn: (this: any) => void }> = [];
  complianceAuditPlugin({
    post: (hook: string, fn: (this: any) => void) => postHooks.push({ hook, fn }),
  } as any);
  postHooks[0].fn.call({ constructor: { collection: { name: "articles" } } });

  state.contextAfterRequests = getCurrentTenantId();
  const events = getComplianceAuditBuffer();
  state.auditCategories = events.map((event) => event.category);
  state.auditReasons = events.map((event) => event.reason || "");
});

Then("HTTP 403 is returned, context clears in finally, and compliance audit records are written", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.equal(state.malformedStatus, 403);
  assert.equal(state.nonMemberStatus, 403);
  assert.equal(state.contextAfterRequests, null);
  assert.ok(state.auditCategories.includes("unauthorized_access"));
  assert.ok(state.auditCategories.includes("data_mutation"));
  assert.ok(state.auditReasons.includes("malformed_x_tenant_id"));
  assert.ok(state.auditReasons.includes("tenant_membership_denied"));
});
