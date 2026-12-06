#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const REQUIRED_FILES = [
  "README.md",
  "BACKLOG.md",
  "ROADMAP.md",
  "docs/PRINCIPLES.md",
  "docs/RUNBOOK.md",
  "docs/CI_CD.md",
  ".env.example",
  "docker-compose.yml",
  "docker-compose.prod.yml",
  "nodejs/package.json",
  "nodejs/Dockerfile",
  ".github/workflows/ci.yml",
  ".github/workflows/release-images.yml",
];

const REQUIRED_README_SECTIONS = [
  "## Compliance defaults",
  "## Local run (without Docker)",
  "## Local run (Docker)",
  "## CI/CD",
];

const REQUIRED_ENV_KEYS = [
  "USER_AGENT",
  "REQUEST_TIMEOUT_SECONDS",
  "REQUEST_RATE_LIMIT_SECONDS",
  "INGEST_LOOKBACK_DAYS",
  "DAILY_POST_HOUR_UTC",
  "DAILY_POST_MINUTE_UTC",
];

const SECRET_PATTERNS = [
  /OPENAI_API_KEY\s*=\s*sk-[A-Za-z0-9]{20,}/,
  /XAI_API_KEY\s*=\s*xai-[A-Za-z0-9]{20,}/,
  /TWITTER_BEARER_TOKEN\s*=\s*[A-Za-z0-9_%-]{40,}/,
  /ghp_[A-Za-z0-9]{36}/,
  /-----BEGIN (?:RSA|EC|OPENSSH|PRIVATE) KEY-----/,
];

const TEXT_EXTENSIONS = new Set([
  ".md",
  ".yml",
  ".yaml",
  ".toml",
  ".ini",
  ".txt",
  ".env",
  ".example",
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
]);

const IGNORE_PATH_PARTS = new Set([
  ".git",
  ".venv",
  ".pytest_cache",
  "__pycache__",
  "node_modules",
  ".runtime",
  "dist",
  "coverage",
]);

const PYTHON_DIRECTORY_NAMES = new Set([
  "__pycache__",
  ".venv",
  ".pytest_cache",
]);

const PYTHON_SCAN_IGNORED_DIRECTORIES = new Set([
  ".git",
  ".runtime",
  "node_modules",
  "dist",
  "coverage",
  ".npm-cache",
]);

const ALLOWED_VERIFICATION_PYTHON_SCRIPTS = new Set([
  "deploy/local-deliverable/smoke_den_mvp.py",
  "nodejs/tests/features/tools/analyze.py",
  "nodejs/tests/features/tools/score.py",
]);

function readFile(relativePath) {
  return fs.readFileSync(path.join(ROOT, relativePath), "utf-8");
}

function checkRequiredFiles(errors) {
  for (const relativePath of REQUIRED_FILES) {
    if (!fs.existsSync(path.join(ROOT, relativePath))) {
      errors.push(`Missing required file: ${relativePath}`);
    }
  }
}

function checkReadmeSections(errors) {
  const readmePath = path.join(ROOT, "README.md");
  if (!fs.existsSync(readmePath)) {
    errors.push("README.md is missing");
    return;
  }
  const content = readFile("README.md");
  for (const section of REQUIRED_README_SECTIONS) {
    if (!content.includes(section)) {
      errors.push(`README missing section: ${section}`);
    }
  }
}

function checkEnvExample(errors) {
  const envPath = path.join(ROOT, ".env.example");
  if (!fs.existsSync(envPath)) {
    errors.push(".env.example is missing");
    return;
  }
  const content = readFile(".env.example");
  for (const key of REQUIRED_ENV_KEYS) {
    const pattern = new RegExp(`^${key}=`, "m");
    if (!pattern.test(content)) {
      errors.push(`.env.example missing key: ${key}`);
    }
  }
}

function checkComposeFiles(errors) {
  for (const composeFile of ["docker-compose.yml", "docker-compose.prod.yml"]) {
    const content = readFile(composeFile);
    if (composeFile === "docker-compose.yml" && !content.includes("context: ./nodejs")) {
      errors.push(`${composeFile} should build from ./nodejs`);
    }
    if (composeFile === "docker-compose.prod.yml" && content.includes("build:")) {
      errors.push("docker-compose.prod.yml must deploy the admitted immutable image without rebuilding source");
    }
    if (!content.includes("8000:8000")) {
      errors.push(`${composeFile} should expose port 8000`);
    }
  }
}

function checkWorkflowStandards(errors) {
  const ci = readFile(".github/workflows/ci.yml");
  if (!ci.includes("node ../scripts/verify_principles.mjs")) {
    errors.push("CI workflow must run Node principles verification");
  }
  if (!ci.includes("node ../scripts/check_migration_guardrails.mjs")) {
    errors.push("CI workflow must run migration guardrail verification");
  }
  if (!ci.includes("node ../scripts/check_dependency_guardrails.mjs")) {
    errors.push("CI workflow must run dependency guardrail verification");
  }
  if (!ci.includes("node ../scripts/check_architecture_boundaries.mjs")) {
    errors.push("CI workflow must run architecture boundary verification");
  }
  if (!ci.includes("node ../scripts/check_boundary_checklist.mjs")) {
    errors.push("CI workflow must run boundary checklist verification");
  }
  if (!ci.includes("node ../scripts/check_ddd_hex_guardrails.mjs")) {
    errors.push("CI workflow must run DDD/Hex guardrail verification");
  }
  if (!ci.includes("npm test")) {
    errors.push("CI workflow must run Node tests");
  }
  if (!ci.includes("compose-smoke")) {
    errors.push("CI workflow should include compose smoke test");
  }

  const release = readFile(".github/workflows/release-images.yml");
  if (!release.includes("workflow_dispatch")) {
    errors.push("Release workflow should support manual dispatch");
  }
  const releasePlatforms = [...release.matchAll(/^\s+platform:\s+(linux\/(?:amd64|arm64))\s*$/gm)]
    .map((match) => match[1])
    .sort();
  if (JSON.stringify(releasePlatforms) !== JSON.stringify(["linux/amd64", "linux/arm64"])
    || !release.includes("platforms: ${{ matrix.platform }}")) {
    errors.push("Release workflow should build multi-arch images");
  }
  if (!release.includes("context: ./nodejs")) {
    errors.push("Release workflow should build from ./nodejs");
  }
}

function checkDependencyGuardrails(errors) {
  const scriptPath = path.join(ROOT, "scripts", "check_dependency_guardrails.mjs");
  if (!fs.existsSync(scriptPath)) {
    errors.push("Missing dependency guardrail script: scripts/check_dependency_guardrails.mjs");
    return;
  }
  const result = spawnSync(process.execPath, [scriptPath, "--silent"], {
    cwd: ROOT,
    encoding: "utf-8",
  });
  if (result.status !== 0) {
    const stderr = String(result.stderr || "").trim();
    const stdout = String(result.stdout || "").trim();
    const details = [stderr, stdout].filter(Boolean).join(" | ");
    errors.push(`Dependency guardrail check failed${details ? `: ${details}` : ""}`);
  }
}

function checkArchitectureBoundaries(errors) {
  const scriptPath = path.join(ROOT, "scripts", "check_architecture_boundaries.mjs");
  if (!fs.existsSync(scriptPath)) {
    errors.push("Missing architecture boundary script: scripts/check_architecture_boundaries.mjs");
    return;
  }
  const result = spawnSync(process.execPath, [scriptPath, "--silent"], {
    cwd: ROOT,
    encoding: "utf-8",
  });
  if (result.status !== 0) {
    const stderr = String(result.stderr || "").trim();
    const stdout = String(result.stdout || "").trim();
    const details = [stderr, stdout].filter(Boolean).join(" | ");
    errors.push(`Architecture boundary check failed${details ? `: ${details}` : ""}`);
  }
}

function checkBoundaryChecklist(errors) {
  const scriptPath = path.join(ROOT, "scripts", "check_boundary_checklist.mjs");
  if (!fs.existsSync(scriptPath)) {
    errors.push("Missing boundary checklist script: scripts/check_boundary_checklist.mjs");
    return;
  }
  const result = spawnSync(process.execPath, [scriptPath, "--silent"], {
    cwd: ROOT,
    encoding: "utf-8",
  });
  if (result.status !== 0) {
    const stderr = String(result.stderr || "").trim();
    const stdout = String(result.stdout || "").trim();
    const details = [stderr, stdout].filter(Boolean).join(" | ");
    errors.push(`Boundary checklist check failed${details ? `: ${details}` : ""}`);
  }
}

function checkDddHexGuardrails(errors) {
  const scriptPath = path.join(ROOT, "scripts", "check_ddd_hex_guardrails.mjs");
  if (!fs.existsSync(scriptPath)) {
    errors.push("Missing DDD/Hex guardrail script: scripts/check_ddd_hex_guardrails.mjs");
    return;
  }
  const result = spawnSync(process.execPath, [scriptPath, "--silent"], {
    cwd: ROOT,
    encoding: "utf-8",
  });
  if (result.status !== 0) {
    const stderr = String(result.stderr || "").trim();
    const stdout = String(result.stdout || "").trim();
    const details = [stderr, stdout].filter(Boolean).join(" | ");
    errors.push(`DDD/Hex guardrail check failed${details ? `: ${details}` : ""}`);
  }
}

function shouldInspectTextFile(fullPath) {
  const rel = path.relative(ROOT, fullPath);
  const parts = rel.split(path.sep);
  if (parts.some((part) => IGNORE_PATH_PARTS.has(part))) return false;
  if (path.basename(fullPath) === ".env.example") return true;
  return TEXT_EXTENSIONS.has(path.extname(fullPath).toLowerCase());
}

function walkFiles(dir, output = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (IGNORE_PATH_PARTS.has(entry.name)) continue;
      walkFiles(fullPath, output);
      continue;
    }
    output.push(fullPath);
  }
  return output;
}

function checkNoHardcodedSecrets(errors) {
  const files = walkFiles(ROOT).filter((fullPath) => shouldInspectTextFile(fullPath));
  for (const fullPath of files) {
    let content = "";
    try {
      content = fs.readFileSync(fullPath, "utf-8");
    } catch {
      continue;
    }
    for (const pattern of SECRET_PATTERNS) {
      if (pattern.test(content)) {
        const rel = path.relative(ROOT, fullPath).split(path.sep).join("/");
        errors.push(`Possible hardcoded secret detected in ${rel}: pattern ${pattern}`);
      }
    }
  }
}

function checkNoPythonArtifacts(errors) {
  const queue = [ROOT];
  while (queue.length) {
    const dir = queue.pop();
    if (!dir) break;

    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const relPath = path.relative(ROOT, fullPath).split(path.sep).join("/");

      if (entry.isDirectory()) {
        if (PYTHON_SCAN_IGNORED_DIRECTORIES.has(entry.name)) {
          continue;
        }
        if (PYTHON_DIRECTORY_NAMES.has(entry.name)) {
          errors.push(`Python artifact directory present: ${relPath}`);
          continue;
        }
        queue.push(fullPath);
        continue;
      }

      if (!entry.isFile()) {
        continue;
      }

      const relPosix = relPath.split(path.sep).join("/");
      if ((entry.name.endsWith(".py") || entry.name.endsWith(".pyc")) && !ALLOWED_VERIFICATION_PYTHON_SCRIPTS.has(relPosix)) {
        errors.push(`Python artifact file present: ${relPath}`);
      }
    }
  }
}

function runChecks() {
  const errors = [];
  checkRequiredFiles(errors);
  checkReadmeSections(errors);
  checkEnvExample(errors);
  checkComposeFiles(errors);
  checkWorkflowStandards(errors);
  checkDependencyGuardrails(errors);
  checkArchitectureBoundaries(errors);
  checkBoundaryChecklist(errors);
  checkDddHexGuardrails(errors);
  checkNoPythonArtifacts(errors);
  checkNoHardcodedSecrets(errors);
  return errors;
}

const errors = runChecks();
if (errors.length) {
  console.error("Principles verification failed:");
  for (const error of errors) {
    console.error(`- ${error}`);
  }
  process.exit(1);
}

console.log("Principles verification passed.");
