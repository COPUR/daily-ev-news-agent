import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { evaluateArchitectureBoundaries } from "../../scripts/check_architecture_boundaries.mjs";
import * as boundaryChecklistModule from "../../scripts/check_boundary_checklist.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const CONFIG_PATH = path.join(REPO_ROOT, "nodejs", "config", "architecture-boundaries.json");
const ROUTES_DIR = path.join(REPO_ROOT, "nodejs", "src", "routes");

function loadBoundaryConfig() {
  return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf-8"));
}

function makeTempWorkspace(files: Record<string, string>) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "den23-boundaries-"));
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(tmpRoot, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content, "utf-8");
  }
  return tmpRoot;
}

describe("DEN-23 (DDD-EDA-029) route boundaries, guardrail bypass closure, and machine-readable context map", () => {
  it("forbids every HTTP route from importing mongoose, mongodb, or infrastructure/mongodb directly", () => {
    const routeFiles = fs.readdirSync(ROUTES_DIR).filter((name) => name.endsWith(".ts")).sort();
    expect(routeFiles.length).toBeGreaterThanOrEqual(15);

    const directHits: string[] = [];
    const importRegex = /(?:import|export)\s+[\s\S]*?from\s+["']([^"']+)["']|(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)/g;
    for (const file of routeFiles) {
      const content = fs.readFileSync(path.join(ROUTES_DIR, file), "utf-8");
      for (const match of content.matchAll(importRegex)) {
        const spec = String(match[1] || match[2] || "").trim();
        if (spec === "mongoose" || spec === "mongodb" || spec.includes("infrastructure/mongodb")) {
          directHits.push(`${file} -> ${spec}`);
        }
      }
    }

    expect(directHits).toEqual([]);
  });

  it("closes all legacy route allowlist bypasses in architecture-boundaries.json and defines a complete machine-readable context map", () => {
    const config = loadBoundaryConfig();

    const routeInfraRule = (config.forbiddenCrossDomainImports ?? []).find(
      (rule: any) => rule.fromPrefix === "nodejs/src/routes/" && rule.toPrefix === "nodejs/src/infrastructure/mongodb/",
    );
    expect(routeInfraRule).toBeDefined();
    expect(routeInfraRule.allowedImporters ?? []).toEqual([]);

    const mongoosePolicy = (config.packageImportPolicies ?? []).find(
      (policy: any) => policy.packageName === "mongoose",
    );
    expect(mongoosePolicy).toBeDefined();
    expect(
      (mongoosePolicy.allowedImporters ?? []).filter((item: string) => item.startsWith("nodejs/src/routes/")),
    ).toEqual([]);

    const routeRepoAllowlist = (config.repositoryOwnershipRules ?? [])
      .flatMap((rule: any) => rule.allowedImporters ?? [])
      .filter((item: string) => item.startsWith("nodejs/src/routes/"));
    expect(routeRepoAllowlist).toEqual([]);

    expect(config.contextMap).toBeDefined();
    expect(config.contextMap.version).toBe(1);
    expect(Object.keys(config.contextMap.contexts ?? {}).length).toBeGreaterThanOrEqual(12);
    expect(Array.isArray(config.contextMap.collections)).toBe(true);
    expect(config.contextMap.collections.length).toBeGreaterThanOrEqual(57);

    const result = evaluateArchitectureBoundaries();
    expect(result.errors).toEqual([]);
    expect(result.summary.contextMapViolationCount).toBe(0);
    expect(result.summary.contextMapCollectionCount).toBe(config.contextMap.collections.length);
  });

  it("rejects synthetic route imports of infrastructure/mongodb (models, connection, repositories) and mongoose", () => {
    const config = loadBoundaryConfig();
    const tmpRoot = makeTempWorkspace({
      "nodejs/src/infrastructure/mongodb/models.ts": "export const ArticleModel = {};\n",
      "nodejs/src/infrastructure/mongodb/connection.ts": "export const pingDatabase = async () => ({ writablePrimary: true });\n",
      "nodejs/src/infrastructure/mongodb/passkeyRepository.ts": "export class MongoPasskeyRepository {}\n",
      "nodejs/src/routes/api.ts": [
        'import mongoose from "mongoose";',
        'import { ArticleModel } from "../infrastructure/mongodb/models.js";',
        "export const a = [mongoose, ArticleModel];",
      ].join("\n"),
      "nodejs/src/routes/health.ts": [
        'import { pingDatabase } from "../infrastructure/mongodb/connection.js";',
        "export const h = pingDatabase;",
      ].join("\n"),
      "nodejs/src/routes/passkeyAuth.ts": [
        'import { MongoPasskeyRepository } from "../infrastructure/mongodb/passkeyRepository.js";',
        "export const p = MongoPasskeyRepository;",
      ].join("\n"),
    });

    try {
      const result = evaluateArchitectureBoundaries({
        rootDir: tmpRoot,
        srcDir: path.join(tmpRoot, "nodejs", "src"),
        config,
      });

      expect(result.summary.packageImportPolicyViolationCount).toBeGreaterThanOrEqual(1);
      expect(result.summary.crossDomainViolationCount).toBeGreaterThanOrEqual(3);
      expect(result.errors.some((e: string) => e.includes("nodejs/src/routes/api.ts") && e.includes("mongoose"))).toBe(true);
      expect(result.errors.some((e: string) => e.includes("nodejs/src/routes/api.ts") && e.includes("models.ts"))).toBe(true);
      expect(result.errors.some((e: string) => e.includes("nodejs/src/routes/health.ts") && e.includes("connection.ts"))).toBe(true);
      expect(result.errors.some((e: string) => e.includes("nodejs/src/routes/passkeyAuth.ts") && e.includes("passkeyRepository.ts"))).toBe(true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("rejects cross-context persistence imports and unassigned, stale, or duplicate collections in the context map", () => {
    const config = loadBoundaryConfig();

    const crossContextRoot = makeTempWorkspace({
      "nodejs/src/infrastructure/mongodb/contentArticleRepository.ts": "export class MongoContentArticleRepository {}\n",
      "nodejs/src/services/newsletter/badCrossContext.ts": [
        'import { MongoContentArticleRepository } from "../../infrastructure/mongodb/contentArticleRepository.js";',
        "export const leak = MongoContentArticleRepository;",
      ].join("\n"),
    });
    try {
      const res = evaluateArchitectureBoundaries({
        rootDir: crossContextRoot,
        srcDir: path.join(crossContextRoot, "nodejs", "src"),
        config,
      });
      expect(res.summary.contextMapViolationCount).toBeGreaterThanOrEqual(1);
      expect(res.errors.some((e: string) => e.includes("newsletter/badCrossContext.ts"))).toBe(true);
    } finally {
      fs.rmSync(crossContextRoot, { recursive: true, force: true });
    }

    const driftRoot = makeTempWorkspace({
      "nodejs/src/infrastructure/mongodb/models.ts": [
        'import mongoose, { Schema } from "mongoose";',
        'const SourceSchema = new Schema({}, { collection: "sources" });',
        'const RogueSchema = new Schema({}, { collection: "rogue_collection" });',
        'export const SourceModel = mongoose.model("Source", SourceSchema);',
        'export const RogueModel = mongoose.model("Rogue", RogueSchema);',
      ].join("\n"),
    });
    try {
      const driftConfig = {
        ...config,
        contextMap: {
          version: 1,
          contexts: {
            source_acquisition: {
              kind: "core",
              servicePrefixes: ["nodejs/src/services/newsSources/"],
              persistenceModules: [],
            },
          },
          collections: [
            { model: "Source", collection: "sources", owner: "source_acquisition", role: "domain_authority" },
            { model: "Source", collection: "sources", owner: "unknown_context", role: "invalid_role" },
            { model: "Stale", collection: "stale_collection", owner: "source_acquisition", role: "domain_authority" },
          ],
        },
      };
      const res = evaluateArchitectureBoundaries({
        rootDir: driftRoot,
        srcDir: path.join(driftRoot, "nodejs", "src"),
        config: driftConfig,
      });
      expect(res.summary.contextMapViolationCount).toBeGreaterThanOrEqual(4);
      expect(res.errors.some((e: string) => e.includes("rogue_collection"))).toBe(true);
      expect(res.errors.some((e: string) => e.includes("stale_collection"))).toBe(true);
      expect(res.errors.some((e: string) => e.includes("unknown_context"))).toBe(true);
      expect(res.errors.some((e: string) => e.toLowerCase().includes("duplicate"))).toBe(true);
    } finally {
      fs.rmSync(driftRoot, { recursive: true, force: true });
    }
  });

  it("closes the ESM .js-to-.ts bypass in check_boundary_checklist.mjs and catches route repository imports", () => {
    const evaluateBoundaryChecklist = (boundaryChecklistModule as any).evaluateBoundaryChecklist;
    expect(typeof evaluateBoundaryChecklist).toBe("function");

    const realResult = evaluateBoundaryChecklist();
    expect(realResult.errors).toEqual([]);
    expect(realResult.summary.repositoryImportCount).toBeGreaterThan(0);
    expect(realResult.summary.routeRepositoryViolationCount).toBe(0);
    expect(realResult.summary.crossDomainRepositoryViolationCount).toBe(0);

    const tmpRoot = makeTempWorkspace({
      "nodejs/src/infrastructure/mongodb/models.ts": "export const SourceModel = {};\n",
      "nodejs/src/infrastructure/mongodb/passkeyRepository.ts": "export class MongoPasskeyRepository {}\n",
      "nodejs/src/routes/leaking.ts": [
        'import { SourceModel } from "../infrastructure/mongodb/models.js";',
        'import { MongoPasskeyRepository } from "../infrastructure/mongodb/passkeyRepository.js";',
        "export const x = [SourceModel, MongoPasskeyRepository];",
      ].join("\n"),
    });
    try {
      const bad = evaluateBoundaryChecklist({ rootDir: tmpRoot });
      expect(bad.summary.routeRepositoryViolationCount).toBeGreaterThanOrEqual(2);
      expect(bad.errors.some((e: string) => e.includes("nodejs/src/routes/leaking.ts"))).toBe(true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("invokes application ports in createPostsRouter without touching MongoDB", async () => {
    const { createPostsRouter } = await import("../src/routes/posts.js");
    const queryService = {
      getLatestDailyPost: vi.fn(async () => ({
        id: "post-1",
        postDate: "2026-12-31",
        items: [{ position: 1, articleId: "a1" }],
      })),
      getDailyPostByDate: vi.fn(async (postDate: string) => (
        postDate === "2026-12-31"
          ? { id: "post-1", postDate, items: [{ position: 1, articleId: "a1" }] }
          : null
      )),
      getOverviewStats: vi.fn(async () => ({ sources: 5, articles: 42, runs: 7, duplicates: 3 })),
    };

    const app = express();
    app.use((createPostsRouter as any)({ queryService }));

    const latest = await request(app).get("/posts/latest");
    expect(latest.status).toBe(200);
    expect(latest.body.id).toBe("post-1");
    expect(queryService.getLatestDailyPost).toHaveBeenCalledTimes(1);

    const byDate = await request(app).get("/posts/2026-12-31");
    expect(byDate.status).toBe(200);
    expect(byDate.body.postDate).toBe("2026-12-31");

    const missing = await request(app).get("/posts/1999-01-01");
    expect(missing.status).toBe(404);

    const stats = await request(app).get("/stats");
    expect(stats.status).toBe(200);
    expect(stats.body).toEqual({ sources: 5, articles: 42, runs: 7, duplicates: 3 });
  });

  it("invokes application ports in createSystemRouter without touching MongoDB", async () => {
    const { createSystemRouter } = await import("../src/routes/system.js");
    const service = {
      listLogsPage: vi.fn(async () => ({
        items: [{ step: "ingestion", level: "info" }],
        total: 1,
        limit: 50,
        offset: 0,
        sortBy: "ts",
        sortDir: "desc",
        hasMore: false,
      })),
      listRecentLogs: vi.fn(async () => [{ step: "ingestion", level: "info" }]),
      getMetrics: vi.fn(async () => ({ days: 7, articlesByDay: [], runsByDay: [] })),
      getRecoverySummary: vi.fn(async () => ({
        days: 7,
        recoveredSteps: 2,
        failedSteps: 0,
        totalRetryAttempts: 1,
        byStep: [],
      })),
    };

    const app = express();
    app.use((createSystemRouter as any)({ service }));

    expect((await request(app).get("/system/logs/page?limit=50")).status).toBe(200);
    expect((await request(app).get("/system/logs/recent?limit=10")).status).toBe(200);
    expect((await request(app).get("/system/metrics?days=7")).status).toBe(200);
    expect((await request(app).get("/system/recovery?days=7")).status).toBe(200);
    expect(service.listLogsPage).toHaveBeenCalledTimes(1);
    expect(service.listRecentLogs).toHaveBeenCalledTimes(1);
    expect(service.getMetrics).toHaveBeenCalledTimes(1);
    expect(service.getRecoverySummary).toHaveBeenCalledTimes(1);
  });

  it("is idempotent when re-running architecture and boundary evaluations consecutively", () => {
    const first = evaluateArchitectureBoundaries();
    const second = evaluateArchitectureBoundaries();
    expect(first.errors).toEqual([]);
    expect(second.errors).toEqual([]);
    expect(first.summary).toEqual(second.summary);
  });
});
