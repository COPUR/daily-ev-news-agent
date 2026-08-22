#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SILENT = process.argv.includes("--silent");
const ALLOW_LOCAL_ENV = process.argv.includes("--allow-local-env");

const LOCAL_ENV_FILES = [".env", "nodejs/.env"];
const EXAMPLE_ENV_FILES = [".env.example", "nodejs/.env.example"];

const SENSITIVE_ENV_KEYS = [
  "RUNTIME_SECRETS_MASTER_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "HUGGINGFACE_API_KEY",
  "LOCAL_LLM_API_KEY",
  "XAI_API_KEY",
  "TWITTER_BEARER_TOKEN",
  "TWITTER_API_KEY",
  "TWITTER_API_SECRET",
  "TWITTER_ACCESS_TOKEN",
  "TWITTER_ACCESS_TOKEN_SECRET",
  "SERPER_API_KEY",
  "INTERNAL_AUTH_PASSWORD",
  "INTERNAL_AUTH_PASSWORD_HASH",
  "INTERNAL_AUTH_JWT_SECRET",
];

const DATA_FILE_REGEX = /\.(csv|tsv)$/i;
const SENSITIVE_DATA_HEADER_PATTERN = /\b(email|e-?posta|mail|phone|telefon|address|contact|tax|vergi)\b|adres/i;

function toPosix(relPath) {
  return relPath.split(path.sep).join("/");
}

function readTextFile(relativePath) {
  return fs.readFileSync(path.join(ROOT, relativePath), "utf-8");
}

function parseEnv(content) {
  const entries = [];
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = trimmed.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) continue;
    const key = match[1];
    let value = match[2].trim();
    if (!(value.startsWith('"') || value.startsWith("'"))) {
      const commentPos = value.indexOf(" #");
      if (commentPos >= 0) value = value.slice(0, commentPos).trim();
    }
    entries.push({ key, value });
  }
  return entries;
}

function normalizeValue(value) {
  let normalized = String(value ?? "").trim();
  if (
    (normalized.startsWith('"') && normalized.endsWith('"')) ||
    (normalized.startsWith("'") && normalized.endsWith("'"))
  ) {
    normalized = normalized.slice(1, -1).trim();
  }
  return normalized;
}

function hasValue(value) {
  return normalizeValue(value).length > 0;
}

function isPlaceholderValue(value) {
  const normalized = normalizeValue(value).toLowerCase();
  if (!normalized) return false;
  if (normalized === "..." || normalized === "<redacted>" || normalized === "<secret>") return true;
  if (normalized === "dummy" || normalized.startsWith("test-") || normalized.startsWith("example-")) return true;
  if (normalized.includes("your_")) return true;
  if (normalized.includes("<") && normalized.includes(">")) return true;
  return false;
}

function listTrackedFiles(errors) {
  const result = spawnSync("git", ["ls-files", "-z"], {
    cwd: ROOT,
    encoding: "utf-8",
  });
  if (result.status !== 0) {
    const stderr = String(result.stderr || "").trim();
    const stdout = String(result.stdout || "").trim();
    const detail = [stderr, stdout].filter(Boolean).join(" | ");
    errors.push(`Unable to list tracked files via git ls-files${detail ? `: ${detail}` : ""}`);
    return [];
  }
  return String(result.stdout || "")
    .split("\u0000")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => toPosix(entry));
}

function checkGitignore(errors) {
  const gitignorePath = path.join(ROOT, ".gitignore");
  if (!fs.existsSync(gitignorePath)) {
    errors.push("Missing .gitignore");
    return;
  }
  const lines = readTextFile(".gitignore")
    .split(/\r?\n/)
    .map((line) => line.trim());
  if (!lines.includes(".env")) {
    errors.push(".gitignore must ignore .env files");
  }
}

function checkTrackedEnvFiles(errors, trackedFiles) {
  const trackedEnvFiles = trackedFiles.filter((relativePath) => {
    const base = path.posix.basename(relativePath);
    if (!base.startsWith(".env")) return false;
    if (base === ".env.example" || base.endsWith(".example")) return false;
    return true;
  });
  if (trackedEnvFiles.length > 0) {
    errors.push(`Tracked env files are not allowed: ${trackedEnvFiles.join(", ")}`);
  }
}

function checkLocalEnvFiles(errors, warnings) {
  for (const relativePath of LOCAL_ENV_FILES) {
    const fullPath = path.join(ROOT, relativePath);
    if (!fs.existsSync(fullPath)) continue;
    const entries = parseEnv(fs.readFileSync(fullPath, "utf-8"));
    const populated = entries.filter((entry) => hasValue(entry.value));
    if (populated.length === 0) continue;
    const sampleKeys = populated.slice(0, 12).map((entry) => entry.key);
    const suffix = populated.length > sampleKeys.length ? ", ..." : "";
    const message = `Local env data detected in ${relativePath}: ${sampleKeys.join(
      ", ",
    )}${suffix}. Remove or clear local .env files before public publish.`;
    if (ALLOW_LOCAL_ENV) {
      warnings.push(message);
    } else {
      errors.push(message);
    }
  }
}

function checkEnvExamples(errors) {
  for (const relativePath of EXAMPLE_ENV_FILES) {
    const fullPath = path.join(ROOT, relativePath);
    if (!fs.existsSync(fullPath)) {
      errors.push(`Missing env template: ${relativePath}`);
      continue;
    }
    const entries = parseEnv(fs.readFileSync(fullPath, "utf-8"));
    const entryMap = new Map(entries.map((entry) => [entry.key, entry.value]));
    for (const key of SENSITIVE_ENV_KEYS) {
      if (!entryMap.has(key)) continue;
      const value = entryMap.get(key) ?? "";
      if (hasValue(value) && !isPlaceholderValue(value)) {
        errors.push(
          `${relativePath} contains a non-empty sensitive default for ${key}. Keep sensitive defaults empty in env templates.`,
        );
      }
    }
  }
}

function checkDataHeaders(errors, trackedFiles) {
  const dataFiles = trackedFiles.filter(
    (relativePath) => DATA_FILE_REGEX.test(relativePath) && relativePath.includes("/data/"),
  );
  for (const relativePath of dataFiles) {
    const fullPath = path.join(ROOT, relativePath);
    let headerLine = "";
    try {
      headerLine = String(fs.readFileSync(fullPath, "utf-8").split(/\r?\n/, 1)[0] || "").trim();
    } catch {
      continue;
    }
    if (!headerLine) continue;
    if (SENSITIVE_DATA_HEADER_PATTERN.test(headerLine)) {
      errors.push(
        `Potential non-anonymized data header in ${relativePath}: ${headerLine}. Remove or anonymize sensitive columns before publishing.`,
      );
    }
  }
}

function runChecks() {
  const errors = [];
  const warnings = [];
  const trackedFiles = listTrackedFiles(errors);
  checkGitignore(errors);
  checkTrackedEnvFiles(errors, trackedFiles);
  checkLocalEnvFiles(errors, warnings);
  checkEnvExamples(errors);
  checkDataHeaders(errors, trackedFiles);
  return { errors, warnings };
}

const { errors, warnings } = runChecks();
if (errors.length > 0) {
  console.error("Migration guardrails failed:");
  for (const error of errors) {
    console.error(`- ${error}`);
  }
  process.exit(1);
}

if (warnings.length > 0) {
  console.warn("Migration guardrails warnings:");
  for (const warning of warnings) {
    console.warn(`- ${warning}`);
  }
}

if (!SILENT) {
  console.log("Migration guardrails passed.");
}
