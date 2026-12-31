import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Given, Then, When } from "@cucumber/cucumber";
import { evaluateArchitectureBoundaries } from "../../../../scripts/check_architecture_boundaries.mjs";
import type { DenAcceptanceWorld } from "../support/world.js";

type BoundaryRule = {
  fromPrefix?: string;
  toPrefix?: string;
  packageName?: string;
  targetPath?: string;
  allowedImporters?: string[];
};

type ContextMapConfig = {
  version?: number;
  contexts?: Record<string, {
    kind?: string;
    servicePrefixes?: string[];
    persistenceModules?: string[];
  }>;
  collections?: Array<{
    model?: string;
    collection?: string;
    owner?: string;
    role?: string;
  }>;
};

type BoundaryConfig = {
  forbiddenCrossDomainImports?: BoundaryRule[];
  packageImportPolicies?: BoundaryRule[];
  repositoryOwnershipRules?: BoundaryRule[];
  contextMap?: ContextMapConfig;
};

type Den23State = {
  config: BoundaryConfig | null;
  repoResult: { errors: string[]; summary: Record<string, number> | null } | null;
  secondRepoResult: { errors: string[]; summary: Record<string, number> | null } | null;
  routeDirectPersistenceHits: string[];
  syntheticRouteErrors: string[];
  syntheticCrossContextErrors: string[];
  syntheticCollectionErrors: string[];
  syntheticDuplicateCollectionErrors: string[];
};

const states = new WeakMap<DenAcceptanceWorld, Den23State>();

function getState(world: DenAcceptanceWorld): Den23State {
  const existing = states.get(world);
  if (existing) return existing;
  const created: Den23State = {
    config: null,
    repoResult: null,
    secondRepoResult: null,
    routeDirectPersistenceHits: [],
    syntheticRouteErrors: [],
    syntheticCrossContextErrors: [],
    syntheticCollectionErrors: [],
    syntheticDuplicateCollectionErrors: [],
  };
  states.set(world, created);
  return created;
}

function repoRoot(): string {
  return path.resolve(process.cwd(), "..");
}

function scanRoutePersistenceImports(): string[] {
  const routesDir = path.join(repoRoot(), "nodejs", "src", "routes");
  const hits: string[] = [];
  const pattern = /(?:import|export)\s+[\s\S]*?from\s+["']([^"']+)["']|(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)/g;
  for (const entry of fs.readdirSync(routesDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".ts")) continue;
    const full = path.join(routesDir, entry.name);
    const content = fs.readFileSync(full, "utf-8");
    for (const match of content.matchAll(pattern)) {
      const specifier = String(match[1] || match[2] || "").trim();
      if (
        specifier === "mongoose"
        || specifier === "mongodb"
        || specifier.includes("infrastructure/mongodb")
      ) {
        hits.push(`nodejs/src/routes/${entry.name} -> ${specifier}`);
      }
    }
  }
  return hits;
}

function withTempWorkspace<T>(files: Record<string, string>, fn: (tmpRoot: string) => T): T {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "den23-bdd-"));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(tmpRoot, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, "utf-8");
    }
    return fn(tmpRoot);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

Given("the repository architecture boundaries and machine-readable context map are loaded", function () {
  const state = getState(this as DenAcceptanceWorld);
  const configPath = path.join(repoRoot(), "nodejs", "config", "architecture-boundaries.json");
  state.config = JSON.parse(fs.readFileSync(configPath, "utf-8")) as BoundaryConfig;
});

When("the DEN-23 boundary and context-map guardrails scan the repository", function () {
  const state = getState(this as DenAcceptanceWorld);
  state.routeDirectPersistenceHits = scanRoutePersistenceImports();
  state.repoResult = evaluateArchitectureBoundaries();
});

Then("no HTTP route imports mongoose, mongodb, or infrastructure\\/mongodb directly", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.deepEqual(state.routeDirectPersistenceHits, []);
  assert.ok(state.repoResult);
  assert.deepEqual(state.repoResult.errors, []);
});

Then("the route boundary rules contain zero route allowlist bypasses", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.config);
  const routeRule = (state.config.forbiddenCrossDomainImports ?? []).find(
    (rule) => rule.fromPrefix === "nodejs/src/routes/" && rule.toPrefix === "nodejs/src/infrastructure/mongodb/",
  );
  assert.ok(routeRule, "Expected forbiddenCrossDomainImports rule from nodejs/src/routes/ to nodejs/src/infrastructure/mongodb/");
  assert.deepEqual(routeRule.allowedImporters ?? [], []);

  const mongoosePolicy = (state.config.packageImportPolicies ?? []).find(
    (policy) => policy.packageName === "mongoose",
  );
  assert.ok(mongoosePolicy, "Expected mongoose packageImportPolicies entry");
  const routeMongooseBypass = (mongoosePolicy.allowedImporters ?? []).filter((item) => item.startsWith("nodejs/src/routes/"));
  assert.deepEqual(routeMongooseBypass, []);

  const repoRouteBypasses = (state.config.repositoryOwnershipRules ?? [])
    .flatMap((rule) => rule.allowedImporters ?? [])
    .filter((item) => item.startsWith("nodejs/src/routes/"));
  assert.deepEqual(repoRouteBypasses, []);
});

Then("the machine-readable context map assigns every registered Mongoose collection to exactly one bounded context", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.config?.contextMap, "Expected machine-readable contextMap in architecture-boundaries.json");
  assert.ok(state.repoResult?.summary);
  assert.equal(state.repoResult.summary.contextMapViolationCount, 0);
  assert.ok((state.repoResult.summary.contextMapCollectionCount ?? 0) >= 57);
  assert.ok((state.repoResult.summary.contextMapContextCount ?? 0) >= 12);
});

Given("synthetic boundary fixtures violating route persistence, cross-context persistence, and collection ownership rules", function () {
  const state = getState(this as DenAcceptanceWorld);
  const configPath = path.join(repoRoot(), "nodejs", "config", "architecture-boundaries.json");
  state.config = JSON.parse(fs.readFileSync(configPath, "utf-8")) as BoundaryConfig;
});

When("the DEN-23 boundary and context-map guardrails evaluate the synthetic fixtures", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.config);

  state.syntheticRouteErrors = withTempWorkspace(
    {
      "nodejs/src/infrastructure/mongodb/models.ts": "export const SourceModel = {};\n",
      "nodejs/src/infrastructure/mongodb/connection.ts": "export const pingDatabase = async () => ({ writablePrimary: true });\n",
      "nodejs/src/routes/api.ts": [
        'import mongoose from "mongoose";',
        'import { SourceModel } from "../infrastructure/mongodb/models.js";',
        'import { pingDatabase } from "../infrastructure/mongodb/connection.js";',
        "export const leak = [mongoose, SourceModel, pingDatabase];",
      ].join("\n"),
    },
    (tmpRoot) => evaluateArchitectureBoundaries({
      rootDir: tmpRoot,
      srcDir: path.join(tmpRoot, "nodejs", "src"),
      config: state.config!,
    }).errors,
  );

  state.syntheticCrossContextErrors = withTempWorkspace(
    {
      "nodejs/src/infrastructure/mongodb/newsSourcesRepository.ts": "export class MongoNewsSourcesRepository {}\n",
      "nodejs/src/services/publishing/crossLeak.ts": [
        'import { MongoNewsSourcesRepository } from "../../infrastructure/mongodb/newsSourcesRepository.js";',
        "export const leak = MongoNewsSourcesRepository;",
      ].join("\n"),
    },
    (tmpRoot) => evaluateArchitectureBoundaries({
      rootDir: tmpRoot,
      srcDir: path.join(tmpRoot, "nodejs", "src"),
      config: state.config!,
    }).errors,
  );

  const syntheticModels = [
    'import mongoose, { Schema } from "mongoose";',
    'const SourceSchema = new Schema({}, { collection: "sources" });',
    'const UnmappedSchema = new Schema({}, { collection: "rogue_unmapped_collection" });',
    'export const SourceModel = mongoose.model("Source", SourceSchema);',
    'export const UnmappedModel = mongoose.model("Unmapped", UnmappedSchema);',
  ].join("\n");

  const minimalConfig: BoundaryConfig = {
    ...state.config,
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
      ],
    },
  };

  state.syntheticCollectionErrors = withTempWorkspace(
    { "nodejs/src/infrastructure/mongodb/models.ts": syntheticModels },
    (tmpRoot) => evaluateArchitectureBoundaries({
      rootDir: tmpRoot,
      srcDir: path.join(tmpRoot, "nodejs", "src"),
      config: minimalConfig,
    }).errors,
  );

  const duplicateConfig: BoundaryConfig = {
    ...minimalConfig,
    contextMap: {
      ...minimalConfig.contextMap,
      collections: [
        { model: "Source", collection: "sources", owner: "source_acquisition", role: "domain_authority" },
        { model: "Source", collection: "sources", owner: "source_acquisition", role: "domain_authority" },
      ],
    },
  };

  state.syntheticDuplicateCollectionErrors = withTempWorkspace(
    {
      "nodejs/src/infrastructure/mongodb/models.ts": [
        'import mongoose, { Schema } from "mongoose";',
        'const SourceSchema = new Schema({}, { collection: "sources" });',
        'export const SourceModel = mongoose.model("Source", SourceSchema);',
      ].join("\n"),
    },
    (tmpRoot) => evaluateArchitectureBoundaries({
      rootDir: tmpRoot,
      srcDir: path.join(tmpRoot, "nodejs", "src"),
      config: duplicateConfig,
    }).errors,
  );
});

Then("direct route imports of mongoose and infrastructure\\/mongodb are rejected", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.syntheticRouteErrors.some((e) => e.includes("nodejs/src/routes/api.ts") && e.includes("mongoose")));
  assert.ok(state.syntheticRouteErrors.some((e) => e.includes("nodejs/src/routes/api.ts") && e.includes("models.ts")));
  assert.ok(state.syntheticRouteErrors.some((e) => e.includes("nodejs/src/routes/api.ts") && e.includes("connection.ts")));
});

Then("cross-context persistence module imports are rejected", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.syntheticCrossContextErrors.some((e) => e.includes("publishing/crossLeak.ts")));
});

Then("unassigned or duplicate Mongoose collections in the context map are rejected", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.syntheticCollectionErrors.some((e) => e.includes("rogue_unmapped_collection")));
  assert.ok(state.syntheticDuplicateCollectionErrors.some((e) => e.toLowerCase().includes("duplicate")));
});

When("the DEN-23 boundary and context-map guardrails run twice consecutively", function () {
  const state = getState(this as DenAcceptanceWorld);
  state.repoResult = evaluateArchitectureBoundaries();
  state.secondRepoResult = evaluateArchitectureBoundaries();
});

Then("both evaluations produce identical zero-violation summaries without duplicating state", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.repoResult);
  assert.ok(state.secondRepoResult);
  assert.deepEqual(state.repoResult.errors, []);
  assert.deepEqual(state.secondRepoResult.errors, []);
  assert.deepEqual(state.repoResult.summary, state.secondRepoResult.summary);
});
