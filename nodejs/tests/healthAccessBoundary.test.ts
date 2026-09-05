import fs from "node:fs";
import path from "node:path";
import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import {
  createLivenessHealthRouter,
  isExternalHealthProbeRequested,
} from "../src/routes/health.js";

describe("health and metrics access boundary", () => {
  it("publishes only a status-only liveness response from the pre-auth health router", async () => {
    const app = express();
    app.use(createLivenessHealthRouter({
      pingDatabase: async () => ({ writablePrimary: true }),
      checkOutbox: async () => true,
      outboxRequired: true,
      cacheTtlMs: 0,
    }));

    const liveness = await request(app).get("/health").expect(200);
    expect(liveness.body).toEqual({ status: "ok" });
    expect(liveness.headers["cache-control"]).toBe("no-store");
    const readiness = await request(app).get("/ready").expect(200);
    expect(readiness.body).toEqual({ status: "ready" });
    expect(readiness.headers["cache-control"]).toBe("no-store");
    await request(app).get("/health/verbose").expect(404);
    await request(app).get("/metrics").expect(404);
  });

  it("fails readiness on live Mongo or broker loss and recovers without sticky state", async () => {
    let databaseReady = true;
    let brokerReady = true;
    const app = express();
    app.use(createLivenessHealthRouter({
      pingDatabase: async () => {
        if (!databaseReady) throw new Error("mongo unavailable");
        return { writablePrimary: true };
      },
      checkOutbox: async () => brokerReady,
      outboxRequired: true,
      timeoutMs: 250,
      cacheTtlMs: 0,
    }));

    await request(app).get("/ready").expect(200, { status: "ready" });
    brokerReady = false;
    await request(app).get("/ready").expect(503, { status: "unavailable" });
    brokerReady = true;
    databaseReady = false;
    await request(app).get("/ready").expect(503, { status: "unavailable" });
    databaseReady = true;
    await request(app).get("/ready").expect(200, { status: "ready" });
  });

  it("bounds readiness dependency latency and exposes no failure details", async () => {
    const app = express();
    app.use(createLivenessHealthRouter({
      pingDatabase: async () => new Promise(() => undefined),
      outboxRequired: false,
      timeoutMs: 100,
      cacheTtlMs: 0,
    }));

    const response = await request(app).get("/ready").expect(503);
    expect(response.body).toEqual({ status: "unavailable" });
  });

  it("rejects a reachable MongoDB member that is not writable", async () => {
    const app = express();
    app.use(createLivenessHealthRouter({
      pingDatabase: async () => ({ writablePrimary: false }),
      checkOutbox: async () => true,
      outboxRequired: true,
      cacheTtlMs: 0,
    }));

    await request(app).get("/ready").expect(503, { status: "unavailable" });
  });

  it("coalesces concurrent public readiness requests into one dependency probe", async () => {
    let releaseDatabase: (() => void) | undefined;
    const pingDatabase = vi.fn(() => new Promise<{ writablePrimary: boolean }>((resolve) => {
      releaseDatabase = () => resolve({ writablePrimary: true });
    }));
    const checkOutbox = vi.fn(async () => true);
    const app = express();
    app.use(createLivenessHealthRouter({
      pingDatabase,
      checkOutbox,
      outboxRequired: true,
      timeoutMs: 500,
      cacheTtlMs: 0,
    }));

    const first = request(app).get("/ready");
    const second = request(app).get("/ready");
    const responses = Promise.all([first, second]);
    await vi.waitFor(() => expect(pingDatabase).toHaveBeenCalledTimes(1));
    expect(checkOutbox).toHaveBeenCalledTimes(1);
    releaseDatabase?.();
    const [firstResponse, secondResponse] = await responses;
    expect(firstResponse.status).toBe(200);
    expect(secondResponse.status).toBe(200);
    expect(pingDatabase).toHaveBeenCalledTimes(1);
  });

  it("retains the shared probe after one dependency fails until all work settles", async () => {
    let releaseDatabase: (() => void) | undefined;
    const pingDatabase = vi.fn(() => new Promise<{ writablePrimary: boolean }>((resolve) => {
      releaseDatabase = () => resolve({ writablePrimary: true });
    }));
    const checkOutbox = vi.fn(() => {
      throw new Error("synchronous broker configuration failure");
    });
    const app = express();
    app.use(createLivenessHealthRouter({
      pingDatabase,
      checkOutbox,
      outboxRequired: true,
      timeoutMs: 100,
      cacheTtlMs: 0,
    }));

    await Promise.all([
      request(app).get("/ready").expect(503),
      request(app).get("/ready").expect(503),
    ]);
    await request(app).get("/ready").expect(503);
    expect(pingDatabase).toHaveBeenCalledTimes(1);
    expect(checkOutbox).toHaveBeenCalledTimes(1);

    releaseDatabase?.();
    await vi.waitFor(() => expect(pingDatabase).toHaveBeenCalledTimes(1));
  });

  it("marks protected operational responses as non-cacheable", () => {
    const healthSource = fs.readFileSync(path.resolve(process.cwd(), "src/routes/health.ts"), "utf8");
    const metricsSource = fs.readFileSync(
      path.resolve(process.cwd(), "src/infrastructure/observability/metrics.ts"),
      "utf8",
    );
    expect(healthSource).toMatch(/health\/verbose[\s\S]{0,180}Cache-Control["'], ["']no-store/);
    expect(metricsSource).toMatch(/router\.get\(["']\/metrics[\s\S]{0,180}Cache-Control["'], ["']no-store/);
  });

  it("requires an explicit affirmative query value before external probes run", () => {
    expect(isExternalHealthProbeRequested(undefined)).toBe(false);
    expect(isExternalHealthProbeRequested("false")).toBe(false);
    expect(isExternalHealthProbeRequested("0")).toBe(false);
    expect(isExternalHealthProbeRequested("true")).toBe(true);
    expect(isExternalHealthProbeRequested("YES")).toBe(true);
  });

  it("keeps verbose health and metrics behind both OAuth middleware layers", () => {
    const source = fs.readFileSync(path.resolve(process.cwd(), "src/routes/api.ts"), "utf8");
    const liveness = source.indexOf("router.use(createLivenessHealthRouter())");
    const authentication = source.indexOf("router.use(createOAuthDpopAuthMiddleware())");
    const authorization = source.indexOf("router.use(createOAuthScopeAuthorizationMiddleware())");
    const verbose = source.indexOf("router.use(createOperationalHealthRouter())");
    const metrics = source.indexOf("router.use(createMetricsRouter())");

    expect(liveness).toBeGreaterThan(-1);
    expect(authentication).toBeGreaterThan(liveness);
    expect(authorization).toBeGreaterThan(authentication);
    expect(verbose).toBeGreaterThan(authorization);
    expect(metrics).toBeGreaterThan(authorization);
  });

  it("contains no raw credentialed axios egress or raw log samples in the health route", () => {
    const source = fs.readFileSync(path.resolve(process.cwd(), "src/routes/health.ts"), "utf8");
    expect(source).not.toMatch(/from ["']axios["']/);
    expect(source).not.toContain("axios.get(");
    expect(source).not.toContain("recentTurkishLogs");
    expect(source).not.toContain("sampleIssues");
    expect(source).not.toContain("latestDocumentId");
  });
});
