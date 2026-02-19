#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const nodeDir = path.join(rootDir, "nodejs");
const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";

const result = spawnSync(npmCmd, ["run", "run:pipeline"], {
  cwd: nodeDir,
  stdio: "inherit",
});

if (result.status !== 0) {
  process.exit(result.status ?? 1);
}
