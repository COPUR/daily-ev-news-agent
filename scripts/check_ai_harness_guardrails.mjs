#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS_DIRS = [
  path.join(ROOT, "nodejs", "src", "services", "editorialHarness"),
  path.join(ROOT, "nodejs", "src", "services", "semanticReview"),
];
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs"]);
const IMPORT_PATTERN = /(?:import\s+[^"']*?\s+from|export\s+[^"']*?\s+from|import\s*\()\s*["']([^"']+)["']/g;

const FORBIDDEN_IMPORTS = [
  { id: "AIH001", pattern: /(?:^|\/)infrastructure\/mongodb(?:\/|$)|(?:^|\/)db\/client(?:\.js)?$/, reason: "tool-free harness code cannot access the database directly" },
  { id: "AIH002", pattern: /^(?:mongoose|@prisma\/client)$/, reason: "tool-free harness code cannot import persistence frameworks" },
  { id: "AIH003", pattern: /(?:^|\/)xPublisher(?:\.js)?$/, reason: "tool-free harness code cannot publish externally" },
  { id: "AIH004", pattern: /(?:^|\/)eventing\/(?:broker|outbox)(?:\.js)?$/, reason: "tool-free harness code cannot publish broker events directly" },
  { id: "AIH005", pattern: /(?:^|\/)catalog(?:\/|$)|(?:^|\/)cpoPricing(?:\/|$)/, reason: "editorial harness code cannot access catalog or CPO domains" },
  { id: "AIH006", pattern: /^node:(?:child_process|fs|worker_threads)$/, reason: "tool-free harness code cannot execute processes or access the filesystem" },
  { id: "AIH007", pattern: /^(?:openai|@anthropic-ai\/sdk)$/, reason: "model providers must be reached through the LLM gateway" },
  { id: "AIH008", pattern: /(?:^|\/)newsPublishing\/(?:agent|index|mongooseAdapter|service)(?:\.js)?$/, reason: "editorial harness code cannot call the X publishing workflow" },
  { id: "AIH009", pattern: /(?:^|\/)publishing\/(?:index|mongooseAdapter|service)(?:\.js)?$/, reason: "editorial harness code cannot access publishing workflow state" },
];

function toPosix(value) {
  return String(value || "").split(path.sep).join("/");
}

function walkFiles(dir, output = []) {
  if (!fs.existsSync(dir)) return output;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(fullPath, output);
      continue;
    }
    if (entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      output.push(fullPath);
    }
  }
  return output;
}

function extractImports(content) {
  const imports = [];
  IMPORT_PATTERN.lastIndex = 0;
  let match = IMPORT_PATTERN.exec(content);
  while (match) {
    imports.push(match[1]);
    match = IMPORT_PATTERN.exec(content);
  }
  return imports;
}

function main() {
  const files = HARNESS_DIRS.flatMap((dir) => walkFiles(dir));
  const violations = [];

  for (const filePath of files) {
    const relativePath = toPosix(path.relative(ROOT, filePath));
    const imports = extractImports(fs.readFileSync(filePath, "utf-8"));
    for (const specifier of imports) {
      for (const rule of FORBIDDEN_IMPORTS) {
        if (!rule.pattern.test(specifier)) continue;
        violations.push({ id: rule.id, file: relativePath, specifier, reason: rule.reason });
      }
    }
  }

  process.stdout.write(`${JSON.stringify({
    guardrail: "editorial_harness_tool_free_boundary",
    scannedFileCount: files.length,
    violationCount: violations.length,
    violations,
  }, null, 2)}\n`);

  if (violations.length > 0) {
    process.stderr.write("AI harness guardrail check failed.\n");
    process.exit(1);
  }
  process.stdout.write("AI harness guardrail check passed.\n");
}

main();
