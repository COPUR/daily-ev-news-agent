#!/usr/bin/env node

const branch = String(
  process.env.GITHUB_HEAD_REF
  || process.env.GITHUB_REF_NAME
  || process.argv[2]
  || "",
).trim();

const ref = String(process.env.GITHUB_REF || "").trim();
if (ref.startsWith("refs/tags/")) {
  process.stdout.write("branch-naming: tag ref detected, skipping check\n");
  process.exit(0);
}

if (!branch) {
  process.stdout.write("branch-naming: no branch context detected, skipping check\n");
  process.exit(0);
}

const allowedExact = new Set(["main", "master", "develop"]);
const allowedPrefixes = [
  "feat/",
  "feature/",
  "bugfix/",
  "hotfix/",
  "release/",
  "chore/",
  "docs/",
  "refactor/",
  "test/",
  "codex/",
  "dependabot/",
  "deploy/",
];

if (allowedExact.has(branch)) {
  process.stdout.write(`branch-naming: accepted branch "${branch}"\n`);
  process.exit(0);
}

const prefix = allowedPrefixes.find((value) => branch.startsWith(value));
if (!prefix) {
  process.stderr.write(
    [
      `branch-naming: rejected branch "${branch}"`,
      "expected one of:",
      `- exact: ${[...allowedExact].join(", ")}`,
      `- prefixes: ${allowedPrefixes.join(", ")}`,
    ].join("\n") + "\n",
  );
  process.exit(1);
}

const suffix = branch.slice(prefix.length);
const slugPattern = /^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*$/;
if (!suffix || !slugPattern.test(suffix)) {
  process.stderr.write(
    [
      `branch-naming: rejected branch "${branch}"`,
      `suffix after "${prefix}" must be lowercase slug segments (a-z, 0-9, ., _, -).`,
      "example: feature/dedup-ai-adjudication",
    ].join("\n") + "\n",
  );
  process.exit(1);
}

process.stdout.write(`branch-naming: accepted branch "${branch}"\n`);
