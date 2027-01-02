#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const TEXT_EXTENSIONS = new Set([
  ".md",
  ".txt",
  ".env",
  ".example",
  ".json",
  ".toml",
  ".yml",
  ".yaml",
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  ".sh",
  ".sql",
  ".puml",
  ".uml",
  ".feature",
]);

const TEXT_BASENAMES = new Set([
  "Dockerfile",
  "Makefile",
  ".env.example",
  ".gitleaks.toml",
  "AGENTS.md",
]);

const IGNORED_BASENAMES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
]);

const ALLOWED_EMAIL_DOMAINS = new Set([
  "example.com",
  "example.org",
  "example.net",
  "example.test",
  "localhost",
  "local",
  "mongodb.example.internal",
  "noreply.github.com",
]);

const ALLOWED_EMAIL_DOMAIN_SUFFIXES = [
  "example.com",
  "example.org",
  "example.net",
  "example.test",
  "localhost",
  "local",
];

const ABSOLUTE_PATH_PATTERNS = [
  {
    rule: "anonymity.absolute_user_home_path",
    regex: /\/Users\/[A-Za-z0-9._-]+\//g,
  },
  {
    rule: "anonymity.absolute_linux_home_path",
    regex: /\/home\/[A-Za-z0-9._-]+\//g,
  },
  {
    rule: "anonymity.absolute_windows_user_path",
    regex: /[A-Za-z]:\\Users\\[A-Za-z0-9._-]+\\/g,
  },
];

const SECRET_PATTERNS = [
  {
    rule: "security.secret.openai_like_key",
    regex: /\bsk-(?!test)[A-Za-z0-9_-]{20,}\b/g,
  },
  {
    rule: "security.secret.huggingface_key",
    regex: /\bhf_[A-Za-z0-9]{20,}\b/g,
  },
  {
    rule: "security.secret.github_pat",
    regex: /\bghp_[A-Za-z0-9]{20,}\b/g,
  },
  {
    rule: "security.secret.slack_token",
    regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  },
  {
    rule: "security.secret.private_key_block",
    regex: /-----BEGIN (?:RSA|EC|OPENSSH|PRIVATE) KEY-----/g,
  },
  {
    rule: "security.secret.jwt_like_literal",
    regex: /\b[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/g,
  },
];

const PERSONAL_IDENTITY_PATTERNS = [
  {
    rule: "anonymity.personal_identity_literal",
    regex: new RegExp("\\b\\u0041li\\b", "gi"),
  },
  {
    rule: "anonymity.personal_identity_literal",
    regex: new RegExp("\\u00c7opur|\\b\\u0041li\\s+\\u0043opur\\b", "gi"),
  },
];

const PERSONAL_IDENTITY_GUARD_ALLOWLIST = new Set([
  "deploy/local-deliverable/smoke_den_mvp.py",
]);

const EMAIL_PATTERN = /\b[A-Z0-9._%+-]+@([A-Z0-9.-]+\.[A-Z]{2,})\b/gi;

function normalizePath(value) {
  return String(value || "").replace(/\\/g, "/");
}

function isTextFile(relPath) {
  const base = path.basename(relPath);
  if (TEXT_BASENAMES.has(base)) return true;
  const ext = path.extname(relPath).toLowerCase();
  return TEXT_EXTENSIONS.has(ext);
}

function listTrackedFiles() {
  const result = spawnSync("git", ["ls-files"], {
    cwd: ROOT,
    encoding: "utf-8",
  });
  if (result.status !== 0) {
    const stderr = String(result.stderr || "").trim();
    throw new Error(`failed to list tracked files: ${stderr || "unknown error"}`);
  }
  return String(result.stdout || "")
    .split(/\r?\n/)
    .map((line) => normalizePath(line).trim())
    .filter(Boolean);
}

function lineOf(content, index) {
  if (!Number.isFinite(index) || index < 0) return 1;
  const head = content.slice(0, index);
  return head.split(/\r?\n/).length;
}

function isTestFile(relPath) {
  return /(^|\/)(tests?|__tests__)\//.test(relPath);
}

function pushFinding(findings, args) {
  findings.push({
    file: args.file,
    line: args.line,
    rule: args.rule,
    sample: String(args.sample || "").replace(/\s+/g, " ").trim().slice(0, 120),
  });
}

export function scanContent(relPathRaw, content) {
  const relPath = normalizePath(relPathRaw);
  const findings = [];
  if (IGNORED_BASENAMES.has(path.basename(relPath))) return findings;
  if (!isTextFile(relPath)) return findings;

  const isHygieneScriptSelf = relPath === "scripts/check_repo_hygiene.mjs";
  if (!isHygieneScriptSelf) {
    for (const pattern of ABSOLUTE_PATH_PATTERNS) {
      pattern.regex.lastIndex = 0;
      const match = pattern.regex.exec(content);
      if (!match) continue;
      pushFinding(findings, {
        file: relPath,
        line: lineOf(content, match.index),
        rule: pattern.rule,
        sample: match[0],
      });
    }
  }

  const isFeatureFile = relPath.toLowerCase().endsWith(".feature");
  const shouldCheckPersonalIdentity =
    !isHygieneScriptSelf
    && !PERSONAL_IDENTITY_GUARD_ALLOWLIST.has(relPath)
    && (!isTestFile(relPath) || isFeatureFile);
  if (shouldCheckPersonalIdentity) {
    for (const pattern of PERSONAL_IDENTITY_PATTERNS) {
      pattern.regex.lastIndex = 0;
      const match = pattern.regex.exec(content);
      if (!match) continue;
      pushFinding(findings, {
        file: relPath,
        line: lineOf(content, match.index),
        rule: pattern.rule,
        sample: "[redacted]",
      });
      break;
    }
  }

  EMAIL_PATTERN.lastIndex = 0;
  let emailMatch;
  while ((emailMatch = EMAIL_PATTERN.exec(content)) !== null) {
    const full = String(emailMatch[0] || "");
    const domain = String(emailMatch[1] || "").toLowerCase();
    if (
      ALLOWED_EMAIL_DOMAINS.has(domain)
      || ALLOWED_EMAIL_DOMAIN_SUFFIXES.some((suffix) => domain.endsWith(`.${suffix}`))
    ) continue;
    pushFinding(findings, {
      file: relPath,
      line: lineOf(content, emailMatch.index),
      rule: "anonymity.external_email_literal",
      sample: full,
    });
    break;
  }

  if (isTestFile(relPath)) {
    return findings;
  }

  for (const pattern of SECRET_PATTERNS) {
    pattern.regex.lastIndex = 0;
    const match = pattern.regex.exec(content);
    if (!match) continue;
    pushFinding(findings, {
      file: relPath,
      line: lineOf(content, match.index),
      rule: pattern.rule,
      sample: match[0],
    });
  }

  return findings;
}

function scanFile(relPath, findings) {
  if (IGNORED_BASENAMES.has(path.basename(relPath))) return;
  if (!isTextFile(relPath)) return;
  const fullPath = path.join(ROOT, relPath);
  if (!fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) return;
  const content = fs.readFileSync(fullPath, "utf-8");
  findings.push(...scanContent(relPath, content));
}

function main() {
  const files = listTrackedFiles();
  const findings = [];
  for (const relPath of files) {
    scanFile(relPath, findings);
  }

  if (!findings.length) {
    process.stdout.write("repo-hygiene: passed (no anonymity/security literal leaks detected in tracked text files)\n");
    return;
  }

  process.stderr.write("repo-hygiene: failed\n");
  for (const finding of findings) {
    process.stderr.write(
      `- ${finding.rule} :: ${finding.file}:${finding.line} :: ${finding.sample}\n`,
    );
  }
  process.exit(1);
}

const isDirectExecution =
  Boolean(process.argv[1])
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`repo-hygiene: error: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
