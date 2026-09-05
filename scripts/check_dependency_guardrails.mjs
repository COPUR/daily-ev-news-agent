#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NODE_DIR = path.join(ROOT, "nodejs");
const PACKAGE_JSON_PATH = path.join(NODE_DIR, "package.json");
const GUARDRAIL_PATH = path.join(NODE_DIR, "config", "dependency-guardrails.json");
const DEFAULT_INVENTORY_PATH = path.join(NODE_DIR, "config", "dependency-inventory.json");

const SOURCE_SCAN_DIRS = [
  path.join(NODE_DIR, "src"),
  path.join(NODE_DIR, "scripts"),
  path.join(NODE_DIR, "tests"),
];

const SOURCE_SCAN_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs"]);

const IGNORE_PATH_PARTS = new Set(["node_modules", ".runtime", "dist", "coverage"]);

function normalizeText(raw) {
  return String(raw || "")
    .replace(/\s+/g, " ")
    .trim();
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf-8"));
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

function shouldScanFile(filePath) {
  const rel = path.relative(ROOT, filePath);
  const parts = rel.split(path.sep);
  if (parts.some((part) => IGNORE_PATH_PARTS.has(part))) return false;
  return SOURCE_SCAN_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

function walkFiles(dir, output = []) {
  if (!fs.existsSync(dir)) return output;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (IGNORE_PATH_PARTS.has(entry.name)) continue;
      walkFiles(fullPath, output);
      continue;
    }
    if (entry.isFile() && shouldScanFile(fullPath)) {
      output.push(fullPath);
    }
  }
  return output;
}

function extractImportsFromContent(content) {
  const imports = [];
  const patterns = [
    /import\s+[^"']*?\s+from\s+["']([^"']+)["']/g,
    /export\s+[^"']*?\s+from\s+["']([^"']+)["']/g,
    /import\s*\(\s*["']([^"']+)["']\s*\)/g,
    /require\s*\(\s*["']([^"']+)["']\s*\)/g,
    /require\.resolve\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const pattern of patterns) {
    let match = pattern.exec(content);
    while (match) {
      imports.push(match[1]);
      match = pattern.exec(content);
    }
  }
  return imports;
}

function collectUsedPackages() {
  const files = SOURCE_SCAN_DIRS.flatMap((dir) => walkFiles(dir, []));
  const used = new Set();
  for (const filePath of files) {
    const content = fs.readFileSync(filePath, "utf-8");
    for (const specifier of extractImportsFromContent(content)) {
      const pkg = normalizePackageName(specifier);
      if (pkg) used.add(pkg);
    }
  }
  return used;
}

function sorted(values) {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b));
}

function normalizeInventoryEntries(rawEntries) {
  if (!Array.isArray(rawEntries)) return [];
  return rawEntries
    .map((entry) => ({
      ...entry,
      name: normalizeText(entry?.name),
    }))
    .filter((entry) => entry.name.length > 0);
}

function runChecks() {
  const errors = [];
  if (!fs.existsSync(PACKAGE_JSON_PATH)) {
    return { errors: [`Missing package.json: ${path.relative(ROOT, PACKAGE_JSON_PATH)}`], summary: null };
  }
  if (!fs.existsSync(GUARDRAIL_PATH)) {
    return { errors: [`Missing dependency guardrail file: ${path.relative(ROOT, GUARDRAIL_PATH)}`], summary: null };
  }

  const pkg = readJson(PACKAGE_JSON_PATH);
  const guardrails = readJson(GUARDRAIL_PATH);
  const inventoryRelative = normalizeText(guardrails.inventoryFile) || "nodejs/config/dependency-inventory.json";
  const inventoryPath = path.join(ROOT, inventoryRelative);

  const dependencies = Object.keys(pkg.dependencies || {});
  const devDependencies = Object.keys(pkg.devDependencies || {});
  const usedPackages = collectUsedPackages();

  const allowedDependencies = new Set(sorted(guardrails.allowedDependencies || []));
  const allowedDevDependencies = new Set(sorted(guardrails.allowedDevDependencies || []));
  const requiredDependencies = new Set(sorted(guardrails.requiredDependencies || []));
  const forbiddenDependencies = new Set(sorted(guardrails.forbiddenDependencies || []));
  const runtimeUnusedAllowlist = new Set(sorted(guardrails.runtimeUnusedAllowlist || []));
  const policyGuards = guardrails.policyGuards || {};
  const requiredMessagingDependencies = new Set(sorted(policyGuards.requiredMessagingDependencies || []));
  const noSqlForbiddenDependencies = new Set(sorted(policyGuards.noSqlForbiddenDependencies || []));

  const inventory = fs.existsSync(inventoryPath) ? readJson(inventoryPath) : null;
  if (!inventory) {
    errors.push(`Missing dependency inventory file: ${path.relative(ROOT, inventoryPath)}`);
  }
  const runtimeInventoryEntries = normalizeInventoryEntries(inventory?.runtimeDependencies);
  const devInventoryEntries = normalizeInventoryEntries(inventory?.devDependencies);
  const runtimeInventoryMap = new Map();
  const devInventoryMap = new Map();

  for (const entry of runtimeInventoryEntries) {
    if (runtimeInventoryMap.has(entry.name)) {
      errors.push(`Duplicate runtime dependency inventory entry: ${entry.name}`);
      continue;
    }
    runtimeInventoryMap.set(entry.name, entry);
  }
  for (const entry of devInventoryEntries) {
    if (devInventoryMap.has(entry.name)) {
      errors.push(`Duplicate dev dependency inventory entry: ${entry.name}`);
      continue;
    }
    devInventoryMap.set(entry.name, entry);
  }

  for (const name of dependencies) {
    if (!allowedDependencies.has(name)) {
      errors.push(`Dependency not in allowlist: ${name}`);
    }
  }
  for (const name of devDependencies) {
    if (!allowedDevDependencies.has(name)) {
      errors.push(`Dev dependency not in allowlist: ${name}`);
    }
  }

  for (const name of requiredDependencies) {
    if (!dependencies.includes(name)) {
      errors.push(`Required dependency missing: ${name}`);
    }
  }

  for (const name of forbiddenDependencies) {
    if (dependencies.includes(name) || devDependencies.includes(name)) {
      errors.push(`Forbidden dependency present: ${name}`);
    }
  }

  for (const name of dependencies) {
    if (runtimeUnusedAllowlist.has(name)) continue;
    if (!usedPackages.has(name)) {
      errors.push(`Unused runtime dependency detected: ${name}`);
    }
  }

  for (const name of dependencies) {
    if (!runtimeInventoryMap.has(name)) {
      errors.push(`Runtime dependency missing from inventory: ${name}`);
    }
  }
  for (const name of devDependencies) {
    if (!devInventoryMap.has(name)) {
      errors.push(`Dev dependency missing from inventory: ${name}`);
    }
  }
  for (const name of runtimeInventoryMap.keys()) {
    if (!dependencies.includes(name)) {
      errors.push(`Inventory runtime dependency not present in package.json: ${name}`);
    }
  }
  for (const name of devInventoryMap.keys()) {
    if (!devDependencies.includes(name)) {
      errors.push(`Inventory dev dependency not present in package.json: ${name}`);
    }
  }

  for (const name of requiredMessagingDependencies) {
    if (!dependencies.includes(name)) {
      errors.push(`Required messaging dependency missing from dependencies: ${name}`);
    }
    if (!requiredDependencies.has(name)) {
      errors.push(`Required messaging dependency missing from requiredDependencies: ${name}`);
    }
  }

  for (const name of noSqlForbiddenDependencies) {
    if (!forbiddenDependencies.has(name)) {
      errors.push(`NoSQL policy forbidden dependency missing from forbiddenDependencies: ${name}`);
    }
  }

  const summary = {
    scannedDirectories: SOURCE_SCAN_DIRS.map((dir) => path.relative(ROOT, dir)),
    inventoryPath: path.relative(ROOT, inventoryPath || DEFAULT_INVENTORY_PATH),
    usedPackageCount: usedPackages.size,
    dependencyCount: dependencies.length,
    devDependencyCount: devDependencies.length,
    inventoryRuntimeCount: runtimeInventoryMap.size,
    inventoryDevDependencyCount: devInventoryMap.size,
    dependencies: sorted(dependencies),
    devDependencies: sorted(devDependencies),
    missingInAllowlistDependencies: sorted(dependencies.filter((name) => !allowedDependencies.has(name))),
    missingInAllowlistDevDependencies: sorted(devDependencies.filter((name) => !allowedDevDependencies.has(name))),
    missingInInventoryDependencies: sorted(dependencies.filter((name) => !runtimeInventoryMap.has(name))),
    missingInInventoryDevDependencies: sorted(devDependencies.filter((name) => !devInventoryMap.has(name))),
    inventoryOnlyRuntimeDependencies: sorted([...runtimeInventoryMap.keys()].filter((name) => !dependencies.includes(name))),
    inventoryOnlyDevDependencies: sorted([...devInventoryMap.keys()].filter((name) => !devDependencies.includes(name))),
    forbiddenDetected: sorted(
      [...dependencies, ...devDependencies].filter((name) => forbiddenDependencies.has(name)),
    ),
    requiredMessagingDependencies: sorted([...requiredMessagingDependencies]),
    missingRequiredMessagingDependencies: sorted(
      [...requiredMessagingDependencies].filter(
        (name) => !dependencies.includes(name) || !requiredDependencies.has(name),
      ),
    ),
    noSqlForbiddenDependencies: sorted([...noSqlForbiddenDependencies]),
    missingNoSqlForbiddenDependencies: sorted(
      [...noSqlForbiddenDependencies].filter((name) => !forbiddenDependencies.has(name)),
    ),
    unusedRuntimeDependencies: sorted(
      dependencies.filter((name) => !runtimeUnusedAllowlist.has(name) && !usedPackages.has(name)),
    ),
  };

  return { errors, summary };
}

function parseArgs(argv) {
  const options = {
    silent: false,
  };
  for (const token of argv) {
    if (token === "--silent") {
      options.silent = true;
    }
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
    console.error("Dependency guardrail check failed:");
    for (const error of errors) {
      console.error(`- ${error}`);
    }
    process.exit(1);
  }
  if (!options.silent) {
    console.log("Dependency guardrail check passed.");
  }
}

if (process.argv[1] && normalizeText(process.argv[1]).endsWith("check_dependency_guardrails.mjs")) {
  main();
}
