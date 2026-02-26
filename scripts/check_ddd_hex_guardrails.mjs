#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CONFIG_PATH = path.join(ROOT, "nodejs", "config", "ddd-hex-guardrails.json");

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs"]);
const IMPORT_PATTERNS = [
  /import\s+[^"']*?\s+from\s+["']([^"']+)["']/g,
  /export\s+[^"']*?\s+from\s+["']([^"']+)["']/g,
  /import\s*\(\s*["']([^"']+)["']\s*\)/g,
  /require\s*\(\s*["']([^"']+)["']\s*\)/g,
];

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

function shouldScanFile(filePath, ignoreParts) {
  const rel = toPosix(path.relative(ROOT, filePath));
  const parts = rel.split("/");
  if (parts.some((part) => ignoreParts.has(part))) return false;
  return SOURCE_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

function walkFiles(dir, ignoreParts, output = []) {
  if (!fs.existsSync(dir)) return output;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (ignoreParts.has(entry.name)) continue;
      walkFiles(full, ignoreParts, output);
      continue;
    }
    if (entry.isFile() && shouldScanFile(full, ignoreParts)) {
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

function startsWithAnyPrefix(value, prefixes) {
  return prefixes.some((prefix) => toPosix(value).startsWith(toPosix(prefix)));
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

function runChecks() {
  const errors = [];
  if (!fs.existsSync(CONFIG_PATH)) {
    return {
      errors: [`Missing DDD/Hex guardrail config: ${toPosix(path.relative(ROOT, CONFIG_PATH))}`],
      summary: null,
    };
  }

  const config = readJson(CONFIG_PATH);
  const scanRoots = Array.isArray(config.scanRoots) ? config.scanRoots : [];
  const ignoreParts = new Set(Array.isArray(config.ignorePathParts) ? config.ignorePathParts : []);
  const forbiddenDirectoryNames = new Set(
    (Array.isArray(config.forbiddenDirectoryNames) ? config.forbiddenDirectoryNames : []).map((value) =>
      String(value || "").trim().toLowerCase(),
    ),
  );
  const forbiddenFileNameRegexes = (Array.isArray(config.forbiddenFileNameRegexes) ? config.forbiddenFileNameRegexes : [])
    .map((value) => new RegExp(String(value || ""), "i"))
    .filter((value) => String(value.source || "").trim().length > 0);
  const importRules = Array.isArray(config.importRules) ? config.importRules : [];

  const files = scanRoots
    .map((relativeRoot) => path.join(ROOT, String(relativeRoot || "")))
    .flatMap((absoluteRoot) => walkFiles(absoluteRoot, ignoreParts, []));

  let filePathViolationCount = 0;
  let importViolationCount = 0;
  let importCount = 0;

  for (const filePath of files) {
    const importerRel = toPosix(path.relative(ROOT, filePath));
    const lowerParts = importerRel.split("/").map((part) => part.toLowerCase());
    if (lowerParts.some((part) => forbiddenDirectoryNames.has(part))) {
      filePathViolationCount += 1;
      errors.push(`Forbidden generic directory name in bounded context path: ${importerRel}`);
    }
    for (const pattern of forbiddenFileNameRegexes) {
      if (pattern.test(importerRel)) {
        filePathViolationCount += 1;
        errors.push(`Forbidden generic filename in bounded context path: ${importerRel} | regex=${pattern.source}`);
      }
    }

    const content = fs.readFileSync(filePath, "utf-8");
    const imports = extractImports(content);
    importCount += imports.length;
    for (const specifierRaw of imports) {
      const specifier = normalizeText(specifierRaw);
      for (const rule of importRules) {
        const ruleId = normalizeText(rule.id) || "unknown_rule";
        const scopePrefixes = Array.isArray(rule.scopePrefixes) ? rule.scopePrefixes.map((value) => toPosix(value)) : [];
        const forbiddenImportRegexes = (
          Array.isArray(rule.forbiddenImportRegexes) ? rule.forbiddenImportRegexes : []
        ).map((value) => new RegExp(String(value || ""), "i"));
        const allowImporters = new Set(
          (Array.isArray(rule.allowImporters) ? rule.allowImporters : []).map((value) => toPosix(String(value || ""))),
        );
        const requireRelativeImport = Boolean(rule.requireRelativeImport);

        if (scopePrefixes.length > 0 && !startsWithAnyPrefix(importerRel, scopePrefixes)) continue;
        if (requireRelativeImport && !specifier.startsWith(".")) continue;
        if (!forbiddenImportRegexes.some((regex) => regex.test(specifier))) continue;
        if (allowImporters.has(importerRel)) continue;

        importViolationCount += 1;
        errors.push(
          [
            `DDD/Hex import anti-pattern violation`,
            `rule=${ruleId}`,
            `importer=${importerRel}`,
            `specifier=${specifier}`,
            `description=${normalizeText(rule.description) || "n/a"}`,
          ].join(" | "),
        );
      }
    }
  }

  return {
    errors,
    summary: {
      scannedFileCount: files.length,
      importCount,
      importRuleCount: importRules.length,
      filePathViolationCount,
      importViolationCount,
    },
  };
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const { errors, summary } = runChecks();
  if (!options.silent && summary) {
    console.log(JSON.stringify(summary, null, 2));
  }
  if (errors.length) {
    console.error("DDD/Hex guardrail check failed:");
    for (const error of errors) {
      console.error(`- ${error}`);
    }
    process.exit(1);
  }
  if (!options.silent) {
    console.log("DDD/Hex guardrail check passed.");
  }
}

if (process.argv[1] && normalizeText(process.argv[1]).endsWith("check_ddd_hex_guardrails.mjs")) {
  main();
}
