#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC_DIR = path.join(ROOT, "nodejs", "src");
const CONFIG_PATH = path.join(ROOT, "nodejs", "config", "architecture-boundaries.json");

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs"]);
const IGNORE_PARTS = new Set(["node_modules", ".runtime", "dist", "coverage"]);
const VALID_RECORD_ROLES = new Set([
  "domain_authority",
  "operational_authority",
  "operational_evidence",
  "technical_delivery",
]);

const IMPORT_PATTERNS = [
  /(?:import|export)\s+([^"']*?)\s+from\s+["']([^"']+)["']/g,
  /import\s*\(\s*["']([^"']+)["']\s*\)/g,
  /require\s*\(\s*["']([^"']+)["']\s*\)/g,
];

function toPosix(value) {
  return String(value || "").split(path.sep).join("/");
}

function normalizeText(raw) {
  return String(raw || "")
    .replace(/\s+/g, " ")
    .trim();
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf-8"));
}

function shouldScanFile(filePath, rootDir) {
  const rel = toPosix(path.relative(rootDir, filePath));
  const parts = rel.split("/");
  if (parts.some((part) => IGNORE_PARTS.has(part))) return false;
  return SOURCE_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

function walkFiles(dir, rootDir, output = []) {
  if (!fs.existsSync(dir)) return output;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (IGNORE_PARTS.has(entry.name)) continue;
      walkFiles(full, rootDir, output);
      continue;
    }
    if (entry.isFile() && shouldScanFile(full, rootDir)) {
      output.push(full);
    }
  }
  return output;
}

function extractImports(content) {
  const imports = [];
  const staticPattern = /(?:import|export)\s+([^"';]+?)\s+from\s+["']([^"']+)["']/g;
  let match = staticPattern.exec(content);
  while (match) {
    const clause = normalizeText(match[1]);
    imports.push({
      specifier: match[2],
      typeOnly: clause.startsWith("type ") || clause.startsWith("type{"),
    });
    match = staticPattern.exec(content);
  }
  for (const dynamicPattern of [IMPORT_PATTERNS[1], IMPORT_PATTERNS[2]]) {
    let dyn = dynamicPattern.exec(content);
    while (dyn) {
      imports.push({ specifier: dyn[1], typeOnly: false });
      dyn = dynamicPattern.exec(content);
    }
  }
  return imports;
}

function normalizePackageName(specifierRaw) {
  const specifier = normalizeText(specifierRaw);
  if (!specifier || specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("node:")) {
    return null;
  }
  if (specifier.startsWith("@")) {
    const parts = specifier.split("/");
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  }
  const [first] = specifier.split("/");
  return first || null;
}

function resolveLocalImport(importerPath, specifierRaw, rootDir) {
  const specifier = normalizeText(specifierRaw);
  if (!specifier) return null;
  if (specifier.startsWith("node:")) return null;
  if (specifier.startsWith("/")) {
    return path.resolve(rootDir, `.${specifier}`);
  }
  if (!specifier.startsWith(".")) return null;

  const base = path.resolve(path.dirname(importerPath), specifier);
  const tsStem = base.endsWith(".js")
    ? base.slice(0, -3)
    : base.endsWith(".mjs")
      ? base.slice(0, -4)
      : base.endsWith(".cjs")
        ? base.slice(0, -4)
        : base;
  const candidates = [
    base,
    `${tsStem}.ts`,
    `${tsStem}.tsx`,
    `${tsStem}.js`,
    `${tsStem}.mjs`,
    `${tsStem}.cjs`,
    path.join(tsStem, "index.ts"),
    path.join(tsStem, "index.tsx"),
    path.join(tsStem, "index.js"),
    path.join(tsStem, "index.mjs"),
    path.join(tsStem, "index.cjs"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

function isAllowlistedImporter(importerRel, rule) {
  const exactAllowlist = Array.isArray(rule.allowedImporters)
    ? rule.allowedImporters.map((item) => toPosix(String(item || ""))).filter(Boolean)
    : [];
  const allowedPrefixes = Array.isArray(rule.allowedImporterPrefixes)
    ? rule.allowedImporterPrefixes.map((prefix) => toPosix(String(prefix || ""))).filter(Boolean)
    : [];
  return exactAllowlist.includes(importerRel) || allowedPrefixes.some((prefix) => startsWithPrefix(importerRel, prefix));
}

function startsWithPrefix(value, prefix) {
  return toPosix(value).startsWith(toPosix(prefix));
}

function extractRegisteredMongoModels(modelsSource) {
  const schemaToCollection = new Map();
  const chunks = String(modelsSource || "").split(/(?=const\s+\w+Schema\s*=\s*new\s+Schema)/);
  for (const chunk of chunks) {
    const schemaMatch = chunk.match(/^const\s+(\w+Schema)\s*=/);
    const collectionMatch = chunk.match(/collection:\s*["']([^"']+)["']/);
    if (schemaMatch && collectionMatch) {
      schemaToCollection.set(schemaMatch[1], collectionMatch[1]);
    }
  }
  const registrations = [];
  const modelPattern = /mongoose\.model\(\s*["']([^"']+)["']\s*,\s*(\w+)\s*\)/g;
  let match = modelPattern.exec(String(modelsSource || ""));
  while (match) {
    const modelName = match[1];
    const schemaName = match[2];
    registrations.push({
      model: modelName,
      collection: schemaToCollection.get(schemaName) || null,
    });
    match = modelPattern.exec(String(modelsSource || ""));
  }
  return registrations;
}

function prepareContextMap(rawContextMap, errors) {
  if (!rawContextMap || typeof rawContextMap !== "object") {
    return {
      present: false,
      contextCount: 0,
      collectionCount: 0,
      contexts: new Map(),
      persistenceOwnerByPath: new Map(),
      serviceOwnerEntries: [],
      collectionByModel: new Map(),
      violationCount: 0,
    };
  }

  let violationCount = 0;
  const contextsObj = rawContextMap.contexts && typeof rawContextMap.contexts === "object"
    ? rawContextMap.contexts
    : {};
  const contexts = new Map();
  const persistenceOwnerByPath = new Map();
  const serviceOwnerEntries = [];

  for (const [contextId, rawDef] of Object.entries(contextsObj)) {
    const def = rawDef && typeof rawDef === "object" ? rawDef : {};
    const servicePrefixes = Array.isArray(def.servicePrefixes)
      ? def.servicePrefixes.map((p) => toPosix(String(p || ""))).filter(Boolean)
      : [];
    const persistenceModules = Array.isArray(def.persistenceModules)
      ? def.persistenceModules.map((p) => toPosix(String(p || ""))).filter(Boolean)
      : [];
    contexts.set(contextId, { servicePrefixes, persistenceModules });

    for (const prefix of servicePrefixes) {
      serviceOwnerEntries.push({ prefix, contextId });
    }
    for (const mod of persistenceModules) {
      const existingOwner = persistenceOwnerByPath.get(mod);
      if (existingOwner && existingOwner !== contextId) {
        violationCount += 1;
        errors.push(
          `Context-map duplicate persistence module owner: ${mod} assigned to both ${existingOwner} and ${contextId}`,
        );
      } else {
        persistenceOwnerByPath.set(mod, contextId);
      }
    }
  }
  // Prefer most specific prefix match first.
  serviceOwnerEntries.sort((a, b) => b.prefix.length - a.prefix.length);

  const rawCollections = Array.isArray(rawContextMap.collections) ? rawContextMap.collections : [];
  const seenModels = new Set();
  const seenCollections = new Set();
  const collectionByModel = new Map();

  for (const entry of rawCollections) {
    const model = normalizeText(entry?.model);
    const collection = normalizeText(entry?.collection);
    const owner = normalizeText(entry?.owner);
    const role = normalizeText(entry?.role);

    if (!model || !collection) {
      violationCount += 1;
      errors.push(`Context-map invalid collection entry: model=${model || "<empty>"} collection=${collection || "<empty>"}`);
      continue;
    }
    if (seenModels.has(model)) {
      violationCount += 1;
      errors.push(`Context-map duplicate model ownership entry: ${model} (${collection})`);
    } else {
      seenModels.add(model);
    }
    if (seenCollections.has(collection)) {
      violationCount += 1;
      errors.push(`Context-map duplicate collection ownership entry: ${collection} (${model})`);
    } else {
      seenCollections.add(collection);
    }
    if (!contexts.has(owner)) {
      violationCount += 1;
      errors.push(`Context-map collection ${collection} (${model}) references unknown owning context: ${owner || "<empty>"}`);
    }
    if (!VALID_RECORD_ROLES.has(role)) {
      violationCount += 1;
      errors.push(`Context-map collection ${collection} (${model}) has invalid record role: ${role || "<empty>"}`);
    }
    if (!collectionByModel.has(model)) {
      collectionByModel.set(model, { model, collection, owner, role });
    }
  }

  return {
    present: true,
    contextCount: contexts.size,
    collectionCount: rawCollections.length,
    contexts,
    persistenceOwnerByPath,
    serviceOwnerEntries,
    collectionByModel,
    violationCount,
  };
}

function resolveServiceContext(importerRel, serviceOwnerEntries) {
  for (const entry of serviceOwnerEntries) {
    if (startsWithPrefix(importerRel, entry.prefix)) {
      return entry.contextId;
    }
  }
  return null;
}

function normalizeCycleKey(raw) {
  return normalizeText(raw)
    .split("->")
    .map((item) => toPosix(item).trim())
    .filter(Boolean)
    .join(" -> ");
}

function canonicalizeCycle(cycleWithRepeat) {
  const cycle = cycleWithRepeat.slice(0, -1);
  if (cycle.length === 0) return null;

  const toJoinedRotation = (nodes) => {
    const rotations = [];
    for (let index = 0; index < nodes.length; index += 1) {
      const rotated = [...nodes.slice(index), ...nodes.slice(0, index)];
      rotations.push(rotated.join(" -> "));
    }
    return rotations.sort((a, b) => a.localeCompare(b))[0] || null;
  };

  const forward = toJoinedRotation(cycle);
  const backward = toJoinedRotation([...cycle].reverse());
  if (!forward) return backward;
  if (!backward) return forward;
  return forward.localeCompare(backward) <= 0 ? forward : backward;
}

function detectImportCycles(graph, allowedImportCycles) {
  const nodes = [...graph.keys()].sort((a, b) => a.localeCompare(b));
  const state = new Map();
  const stack = [];
  const stackIndex = new Map();
  const cycleByKey = new Map();

  const visit = (node) => {
    state.set(node, 1);
    stack.push(node);
    stackIndex.set(node, stack.length - 1);

    const edges = graph.get(node) || new Set();
    for (const target of edges) {
      const targetState = state.get(target) || 0;
      if (targetState === 0) {
        visit(target);
        continue;
      }
      if (targetState !== 1) continue;

      const startIndex = stackIndex.get(target);
      if (startIndex === undefined) continue;
      const cycle = [...stack.slice(startIndex), target];
      const key = canonicalizeCycle(cycle);
      if (!key || allowedImportCycles.has(key) || cycleByKey.has(key)) continue;
      cycleByKey.set(key, cycle);
    }

    stack.pop();
    stackIndex.delete(node);
    state.set(node, 2);
  };

  for (const node of nodes) {
    if ((state.get(node) || 0) === 0) {
      visit(node);
    }
  }

  return [...cycleByKey.entries()].map(([key]) => {
    const nodesInCycle = key.split(" -> ");
    return {
      key,
      path: `${nodesInCycle.join(" -> ")} -> ${nodesInCycle[0]}`,
    };
  });
}

export function evaluateArchitectureBoundaries(options = {}) {
  const rootDir = options.rootDir || ROOT;
  const srcDir = options.srcDir || path.join(rootDir, "nodejs", "src");
  const configPath = options.configPath || CONFIG_PATH;
  const errors = [];

  if (!options.config && !fs.existsSync(configPath)) {
    return {
      errors: [`Missing architecture boundaries config: ${toPosix(path.relative(rootDir, configPath))}`],
      summary: null,
    };
  }

  const config = options.config || readJson(configPath);
  const forbiddenCrossDomainImports = Array.isArray(config.forbiddenCrossDomainImports)
    ? config.forbiddenCrossDomainImports
    : [];
  const packageImportPolicies = Array.isArray(config.packageImportPolicies)
    ? config.packageImportPolicies
    : [];
  const repositoryOwnershipRules = Array.isArray(config.repositoryOwnershipRules)
    ? config.repositoryOwnershipRules
    : [];
  const allowedImportCycles = new Set(
    (Array.isArray(config.allowedImportCycles) ? config.allowedImportCycles : [])
      .map((item) => normalizeCycleKey(item))
      .filter(Boolean),
  );
  const contextMapState = prepareContextMap(config.contextMap, errors);

  const files = walkFiles(srcDir, rootDir);
  const fileRelativePaths = files.map((filePath) => toPosix(path.relative(rootDir, filePath)));
  const scannedFileSet = new Set(fileRelativePaths);
  const localImportGraph = new Map(fileRelativePaths.map((relativePath) => [relativePath, new Set()]));

  let importCount = 0;
  let scannedFilesReadCount = 0;
  let crossDomainViolationCount = 0;
  let legacyPersistenceViolationCount = 0;
  let importCycleViolationCount = 0;
  let packageImportPolicyViolationCount = 0;
  let repositoryOwnershipViolationCount = 0;
  let contextMapViolationCount = contextMapState.violationCount;
  let modelsFileContent = null;

  for (const filePath of files) {
    const importerRel = toPosix(path.relative(rootDir, filePath));
    const content = fs.readFileSync(filePath, "utf-8");
    scannedFilesReadCount += 1;
    if (importerRel === "nodejs/src/infrastructure/mongodb/models.ts") {
      modelsFileContent = content;
    }

    const imports = extractImports(content);
    importCount += imports.length;
    const importerContext = contextMapState.present
      ? resolveServiceContext(importerRel, contextMapState.serviceOwnerEntries)
      : null;

    for (const { specifier, typeOnly } of imports) {
      const localTarget = resolveLocalImport(filePath, specifier, rootDir);
      const targetRel = localTarget ? toPosix(path.relative(rootDir, localTarget)) : null;
      const packageName = normalizePackageName(specifier);

      for (const policy of packageImportPolicies) {
        const guardedPackage = normalizeText(policy.packageName);
        if (!guardedPackage || packageName !== guardedPackage) continue;
        if (!isAllowlistedImporter(importerRel, policy)) {
          const allowedPrefixes = Array.isArray(policy.allowedImporterPrefixes)
            ? policy.allowedImporterPrefixes.map((prefix) => toPosix(String(prefix || ""))).filter(Boolean)
            : [];
          packageImportPolicyViolationCount += 1;
          errors.push(
            [
              `Package import boundary violation: ${importerRel} imports ${specifier}`,
              `allowed=${allowedPrefixes.join(",") || "<none>"}`,
              `reason=${normalizeText(policy.reason) || "n/a"}`,
            ].join(" | "),
          );
        }
      }

      if (!typeOnly && targetRel && scannedFileSet.has(targetRel)) {
        localImportGraph.get(importerRel)?.add(targetRel);
      }

      if (targetRel) {
        for (const rule of forbiddenCrossDomainImports) {
          const fromPrefix = toPosix(String(rule.fromPrefix || ""));
          const toPrefix = toPosix(String(rule.toPrefix || ""));
          if (!fromPrefix || !toPrefix) continue;
          if (
            startsWithPrefix(importerRel, fromPrefix) &&
            startsWithPrefix(targetRel, toPrefix) &&
            !isAllowlistedImporter(importerRel, rule)
          ) {
            crossDomainViolationCount += 1;
            errors.push(
              [
                `Cross-domain boundary violation: ${importerRel} -> ${targetRel}`,
                `rule[from=${fromPrefix}, to=${toPrefix}]`,
                `reason=${normalizeText(rule.reason) || "n/a"}`,
              ].join(" | "),
            );
          }
        }

        for (const rule of repositoryOwnershipRules) {
          const targetPath = toPosix(String(rule.targetPath || ""));
          if (!targetPath || targetRel !== targetPath) continue;
          if (!isAllowlistedImporter(importerRel, rule)) {
            repositoryOwnershipViolationCount += 1;
            errors.push(
              [
                `Repository ownership boundary violation: ${importerRel} -> ${targetRel}`,
                `owner=${(rule.allowedImporters || []).join(",") || "<none>"}`,
                `reason=${normalizeText(rule.reason) || "n/a"}`,
              ].join(" | "),
            );
          }
        }

        if (contextMapState.present) {
          const targetPersistenceOwner = contextMapState.persistenceOwnerByPath.get(targetRel);
          if (targetPersistenceOwner) {
            if (startsWithPrefix(importerRel, "nodejs/src/routes/")) {
              contextMapViolationCount += 1;
              errors.push(
                `Context-map route persistence violation: ${importerRel} -> ${targetRel} (owned by ${targetPersistenceOwner})`,
              );
            } else if (importerContext && importerContext !== targetPersistenceOwner) {
              contextMapViolationCount += 1;
              errors.push(
                `Context-map cross-context persistence violation: ${importerRel} [${importerContext}] -> ${targetRel} [${targetPersistenceOwner}]`,
              );
            }
          }
        }
      }

      const forbiddenLegacyPackage = ["@prisma/client", "@prisma/adapter-better-sqlite3", "prisma", "sqlite3", "better-sqlite3"].includes(packageName || "");
      const forbiddenLegacyTarget = targetRel === "nodejs/src/db/client.ts" || /(?:^|\/)prisma(?:\/|$)/.test(targetRel || "");
      if (forbiddenLegacyPackage || forbiddenLegacyTarget) {
        legacyPersistenceViolationCount += 1;
        errors.push(`Decommissioned persistence import: ${importerRel} imports ${specifier}`);
      }
    }
  }

  if (contextMapState.present && modelsFileContent !== null) {
    const declaredModels = extractRegisteredMongoModels(modelsFileContent);
    if (declaredModels.length > 0 || options.requireCollectionInventory === true) {
      const declaredModelSet = new Set();
      for (const { model, collection } of declaredModels) {
        declaredModelSet.add(model);
        const mapped = contextMapState.collectionByModel.get(model);
        if (!mapped) {
          contextMapViolationCount += 1;
          errors.push(
            `Context-map unassigned collection: Mongoose model ${model} (collection=${collection || "unknown"}) is missing from contextMap.collections`,
          );
          continue;
        }
        if (collection && mapped.collection !== collection) {
          contextMapViolationCount += 1;
          errors.push(
            `Context-map collection mismatch for ${model}: models.ts declares ${collection}, contextMap declares ${mapped.collection}`,
          );
        }
      }
      for (const [model, mapped] of contextMapState.collectionByModel.entries()) {
        if (!declaredModelSet.has(model)) {
          contextMapViolationCount += 1;
          errors.push(
            `Context-map stale collection entry: ${model} (${mapped.collection}) is not declared in models.ts`,
          );
        }
      }
    }
  }

  const importCycles = detectImportCycles(localImportGraph, allowedImportCycles);
  importCycleViolationCount = importCycles.length;
  for (const cycle of importCycles) {
    errors.push(`Import cycle detected: ${cycle.path}`);
  }

  return {
    errors,
    summary: {
      scannedFileCount: files.length,
      scannedFilesReadCount,
      importCount,
      crossDomainRuleCount: forbiddenCrossDomainImports.length,
      crossDomainViolationCount,
      legacyPersistenceViolationCount,
      importCycleViolationCount,
      packageImportPolicyCount: packageImportPolicies.length,
      packageImportPolicyViolationCount,
      repositoryOwnershipRuleCount: repositoryOwnershipRules.length,
      repositoryOwnershipViolationCount,
      contextMapContextCount: contextMapState.contextCount,
      contextMapCollectionCount: contextMapState.collectionCount,
      contextMapViolationCount,
      allowedImportCycleCount: allowedImportCycles.size,
    },
  };
}

function runChecks() {
  return evaluateArchitectureBoundaries();
}

function parseArgs(argv) {
  const options = {
    silent: false,
  };
  for (const token of argv) {
    if (token === "--silent") options.silent = true;
  }
  return options;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const { errors, summary } = runChecks();
  if (!options.silent && summary) {
    console.log(JSON.stringify(summary, null, 2));
  }
  if (errors.length) {
    console.error("Architecture boundary check failed:");
    for (const error of errors) {
      console.error(`- ${error}`);
    }
    process.exit(1);
  }
  if (!options.silent) {
    console.log("Architecture boundary check passed.");
  }
}

if (process.argv[1] && normalizeText(process.argv[1]).endsWith("check_architecture_boundaries.mjs")) {
  main();
}
