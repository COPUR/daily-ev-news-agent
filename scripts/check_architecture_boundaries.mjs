#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC_DIR = path.join(ROOT, "nodejs", "src");
const CONFIG_PATH = path.join(ROOT, "nodejs", "config", "architecture-boundaries.json");

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs"]);
const IGNORE_PARTS = new Set(["node_modules", ".runtime", "dist", "coverage"]);

const IMPORT_PATTERNS = [
  /import\s+[^"']*?\s+from\s+["']([^"']+)["']/g,
  /export\s+[^"']*?\s+from\s+["']([^"']+)["']/g,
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

function shouldScanFile(filePath) {
  const rel = toPosix(path.relative(ROOT, filePath));
  const parts = rel.split("/");
  if (parts.some((part) => IGNORE_PARTS.has(part))) return false;
  return SOURCE_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

function walkFiles(dir, output = []) {
  if (!fs.existsSync(dir)) return output;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (IGNORE_PARTS.has(entry.name)) continue;
      walkFiles(full, output);
      continue;
    }
    if (entry.isFile() && shouldScanFile(full)) {
      output.push(full);
    }
  }
  return output;
}

function extractImports(content) {
  const imports = [];
  for (const pattern of IMPORT_PATTERNS) {
    let match = pattern.exec(content);
    while (match) {
      imports.push(match[1]);
      match = pattern.exec(content);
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

function resolveLocalImport(importerPath, specifierRaw) {
  const specifier = normalizeText(specifierRaw);
  if (!specifier) return null;
  if (specifier.startsWith("node:")) return null;
  if (specifier.startsWith("/")) {
    return path.resolve(ROOT, `.${specifier}`);
  }
  if (!specifier.startsWith(".")) return null;

  const base = path.resolve(path.dirname(importerPath), specifier);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    `${base}.mjs`,
    `${base}.cjs`,
    path.join(base, "index.ts"),
    path.join(base, "index.tsx"),
    path.join(base, "index.js"),
    path.join(base, "index.mjs"),
    path.join(base, "index.cjs"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

function startsWithPrefix(value, prefix) {
  return toPosix(value).startsWith(toPosix(prefix));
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

function runChecks() {
  const errors = [];
  if (!fs.existsSync(CONFIG_PATH)) {
    return {
      errors: [`Missing architecture boundaries config: ${toPosix(path.relative(ROOT, CONFIG_PATH))}`],
      summary: null,
    };
  }

  const config = readJson(CONFIG_PATH);
  const forbiddenCrossDomainImports = Array.isArray(config.forbiddenCrossDomainImports)
    ? config.forbiddenCrossDomainImports
    : [];
  const packageImportPolicies = Array.isArray(config.packageImportPolicies)
    ? config.packageImportPolicies
    : [];
  const allowedImportCycles = new Set(
    (Array.isArray(config.allowedImportCycles) ? config.allowedImportCycles : [])
      .map((item) => normalizeCycleKey(item))
      .filter(Boolean),
  );

  const files = walkFiles(SRC_DIR);
  const fileRelativePaths = files.map((filePath) => toPosix(path.relative(ROOT, filePath)));
  const scannedFileSet = new Set(fileRelativePaths);
  const localImportGraph = new Map(fileRelativePaths.map((relativePath) => [relativePath, new Set()]));

  let importCount = 0;
  let crossDomainViolationCount = 0;
  let legacyPersistenceViolationCount = 0;
  let importCycleViolationCount = 0;
  let packageImportPolicyViolationCount = 0;

  for (const filePath of files) {
    const importerRel = toPosix(path.relative(ROOT, filePath));
    const content = fs.readFileSync(filePath, "utf-8");
    const imports = extractImports(content);
    importCount += imports.length;

    for (const specifier of imports) {
      const localTarget = resolveLocalImport(filePath, specifier);
      const targetRel = localTarget ? toPosix(path.relative(ROOT, localTarget)) : null;
      const packageName = normalizePackageName(specifier);

      for (const policy of packageImportPolicies) {
        const guardedPackage = normalizeText(policy.packageName);
        if (!guardedPackage || packageName !== guardedPackage) continue;
        const allowedPrefixes = Array.isArray(policy.allowedImporterPrefixes)
          ? policy.allowedImporterPrefixes.map((prefix) => toPosix(String(prefix || ""))).filter(Boolean)
          : [];
        if (!allowedPrefixes.some((prefix) => startsWithPrefix(importerRel, prefix))) {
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

      if (targetRel && scannedFileSet.has(targetRel)) {
        localImportGraph.get(importerRel)?.add(targetRel);
      }

      if (targetRel) {
        for (const rule of forbiddenCrossDomainImports) {
          const fromPrefix = toPosix(String(rule.fromPrefix || ""));
          const toPrefix = toPosix(String(rule.toPrefix || ""));
          if (!fromPrefix || !toPrefix) continue;
          if (startsWithPrefix(importerRel, fromPrefix) && startsWithPrefix(targetRel, toPrefix)) {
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
      }

      const forbiddenLegacyPackage = ["@prisma/client", "@prisma/adapter-better-sqlite3", "prisma", "sqlite3", "better-sqlite3"].includes(packageName || "");
      const forbiddenLegacyTarget = targetRel === "nodejs/src/db/client.ts" || /(?:^|\/)prisma(?:\/|$)/.test(targetRel || "");
      if (forbiddenLegacyPackage || forbiddenLegacyTarget) {
        legacyPersistenceViolationCount += 1;
        errors.push(`Decommissioned persistence import: ${importerRel} imports ${specifier}`);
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
      importCount,
      crossDomainRuleCount: forbiddenCrossDomainImports.length,
      crossDomainViolationCount,
      legacyPersistenceViolationCount,
      importCycleViolationCount,
      packageImportPolicyCount: packageImportPolicies.length,
      packageImportPolicyViolationCount,
      allowedImportCycleCount: allowedImportCycles.size,
    },
  };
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
