#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CONFIG_PATH = path.join(ROOT, "nodejs", "config", "boundary-checklist.json");

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs"]);
const IMPORT_PATTERNS = [
  /import\s+[^"']*?\s+from\s+["']([^"']+)["']/g,
  /export\s+[^"']*?\s+from\s+["']([^"']+)["']/g,
  /import\s*\(\s*["']([^"']+)["']\s*\)/g,
  /require\s*\(\s*["']([^"']+)["']\s*\)/g,
];

const ROUTE_PREFIX = "nodejs/src/routes/";
const SERVICE_PREFIX = "nodejs/src/services/";

function normalizeText(raw) {
  return String(raw || "")
    .replace(/\s+/g, " ")
    .trim();
}

function toPosix(value) {
  return String(value || "").split(path.sep).join("/");
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf-8"));
}

function shouldScanFile(filePath, rootDir, ignoreParts) {
  const rel = toPosix(path.relative(rootDir, filePath));
  const parts = rel.split("/");
  if (parts.some((part) => ignoreParts.has(part))) return false;
  return SOURCE_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

function walkFiles(dir, rootDir, ignoreParts, output = []) {
  if (!fs.existsSync(dir)) return output;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (ignoreParts.has(entry.name)) continue;
      walkFiles(fullPath, rootDir, ignoreParts, output);
      continue;
    }
    if (entry.isFile() && shouldScanFile(fullPath, rootDir, ignoreParts)) {
      output.push(fullPath);
    }
  }
  return output;
}

function extractImports(content) {
  const imports = [];
  for (const pattern of IMPORT_PATTERNS) {
    pattern.lastIndex = 0;
    let match = pattern.exec(content);
    while (match) {
      imports.push(match[1]);
      match = pattern.exec(content);
    }
  }
  return imports;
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

function getServiceDomain(relativePath) {
  const rel = toPosix(relativePath);
  if (!rel.startsWith(SERVICE_PREFIX)) return null;
  const remainder = rel.slice(SERVICE_PREFIX.length);
  const [first] = remainder.split("/");
  if (!first || first.includes(".")) return null;
  return first;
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

export function evaluateBoundaryChecklist(options = {}) {
  const rootDir = options.rootDir || ROOT;
  const configPath = options.configPath || CONFIG_PATH;
  const errors = [];
  if (!options.config && !fs.existsSync(configPath)) {
    return {
      errors: [`Missing boundary checklist config: ${toPosix(path.relative(rootDir, configPath))}`],
      summary: null,
    };
  }

  const config = options.config || readJson(configPath);
  const scanRoots = (Array.isArray(config.scanRoots) ? config.scanRoots : [])
    .map((value) => path.join(rootDir, String(value || "")))
    .filter((value) => String(value || "").trim().length > 0);
  const ignoreParts = new Set(
    (Array.isArray(config.ignorePathParts) ? config.ignorePathParts : [])
      .map((value) => String(value || "").trim())
      .filter(Boolean),
  );
  const allowRouteRepositoryImporters = new Set(
    (Array.isArray(config.allowRouteRepositoryImporters) ? config.allowRouteRepositoryImporters : []).map((value) =>
      toPosix(String(value || "")),
    ),
  );
  const allowCrossDomainRepositoryImporters = new Set(
    (Array.isArray(config.allowCrossDomainRepositoryImporters) ? config.allowCrossDomainRepositoryImporters : []).map(
      (value) => toPosix(String(value || "")),
    ),
  );

  const repositoryFileNameRegexes = [];
  for (const entry of Array.isArray(config.repositoryFileNameRegexes) ? config.repositoryFileNameRegexes : []) {
    const source = String(entry || "").trim();
    if (!source) continue;
    try {
      repositoryFileNameRegexes.push(new RegExp(source, "i"));
    } catch (error) {
      errors.push(`Invalid repositoryFileNameRegexes entry: ${source} (${normalizeText(error?.message) || "invalid"})`);
    }
  }

  if (scanRoots.length === 0) {
    errors.push("Boundary checklist scanRoots cannot be empty.");
  }
  if (repositoryFileNameRegexes.length === 0) {
    errors.push("Boundary checklist repositoryFileNameRegexes cannot be empty.");
  }

  const fileSet = new Set();
  for (const scanRoot of scanRoots) {
    for (const filePath of walkFiles(scanRoot, rootDir, ignoreParts, [])) {
      fileSet.add(filePath);
    }
  }
  const files = [...fileSet].sort((a, b) => toPosix(a).localeCompare(toPosix(b)));

  let importCount = 0;
  let repositoryImportCount = 0;
  let routeRepositoryViolationCount = 0;
  let crossDomainRepositoryViolationCount = 0;

  for (const filePath of files) {
    const importerRel = toPosix(path.relative(rootDir, filePath));
    const content = fs.readFileSync(filePath, "utf-8");
    const imports = extractImports(content);
    importCount += imports.length;

    for (const specifier of imports) {
      const localTarget = resolveLocalImport(filePath, specifier, rootDir);
      if (!localTarget) continue;

      const targetRel = toPosix(path.relative(rootDir, localTarget));
      const isRepositoryTarget = repositoryFileNameRegexes.some((regex) => regex.test(targetRel));
      if (!isRepositoryTarget) continue;
      repositoryImportCount += 1;

      if (importerRel.startsWith(ROUTE_PREFIX) && !allowRouteRepositoryImporters.has(importerRel)) {
        routeRepositoryViolationCount += 1;
        errors.push(
          [
            `Route repository boundary violation`,
            `importer=${importerRel}`,
            `target=${targetRel}`,
            `specifier=${normalizeText(specifier)}`,
          ].join(" | "),
        );
      }

      const importerDomain = getServiceDomain(importerRel);
      const targetDomain = getServiceDomain(targetRel);
      if (
        importerDomain &&
        targetDomain &&
        importerDomain !== targetDomain &&
        !allowCrossDomainRepositoryImporters.has(importerRel)
      ) {
        crossDomainRepositoryViolationCount += 1;
        errors.push(
          [
            `Cross-domain repository boundary violation`,
            `importer=${importerRel}`,
            `target=${targetRel}`,
            `importerDomain=${importerDomain}`,
            `targetDomain=${targetDomain}`,
            `specifier=${normalizeText(specifier)}`,
          ].join(" | "),
        );
      }
    }
  }

  return {
    errors,
    summary: {
      scannedFileCount: files.length,
      scanRootCount: scanRoots.length,
      importCount,
      repositoryImportCount,
      routeRepositoryViolationCount,
      crossDomainRepositoryViolationCount,
      allowRouteRepositoryImporterCount: allowRouteRepositoryImporters.size,
      allowCrossDomainRepositoryImporterCount: allowCrossDomainRepositoryImporters.size,
      repositoryFileNameRegexCount: repositoryFileNameRegexes.length,
    },
  };
}

function runChecks() {
  return evaluateBoundaryChecklist();
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const { errors, summary } = runChecks();
  if (!options.silent && summary) {
    console.log(JSON.stringify(summary, null, 2));
  }
  if (errors.length) {
    console.error("Boundary checklist check failed:");
    for (const error of errors) {
      console.error(`- ${error}`);
    }
    process.exit(1);
  }
  if (!options.silent) {
    console.log("Boundary checklist check passed.");
  }
}

if (process.argv[1] && normalizeText(process.argv[1]).endsWith("check_boundary_checklist.mjs")) {
  main();
}
