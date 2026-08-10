#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildLocalRuntimeEnv } from "./local-runtime-env.mjs";
import { injectLocalRuntimeSecretMasterKey } from "./macos-keychain-runtime-secret.mjs";

const nodeRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(nodeRoot, "..");
process.chdir(nodeRoot);

function run(command, args, cwd = nodeRoot) {
  const result = spawnSync(command, args, { cwd, stdio: "inherit", env: process.env });
  if (result.status !== 0) process.exit(result.status || 1);
}

const envFile = path.join(nodeRoot, ".env");
if (!fs.existsSync(envFile)) fs.copyFileSync(path.join(nodeRoot, ".env.example"), envFile);
if (!fs.existsSync(path.join(nodeRoot, "node_modules"))) run(process.platform === "win32" ? "npm.cmd" : "npm", ["install"]);

const docker = spawnSync("docker", ["compose", "version"], { cwd: repoRoot, stdio: "ignore" });
if (docker.status !== 0) {
  process.stderr.write("Docker Compose is required to bootstrap the local MongoDB replica set.\n");
  process.exit(1);
}

run("docker", ["compose", "up", "-d", "mongodb", "mongodb-init", "llm-mock"], repoRoot);
run(process.platform === "win32" ? "npm.cmd" : "npm", ["run", "mongo:indexes"]);

const child = spawn(process.platform === "win32" ? "npm.cmd" : "npm", ["run", "dev"], {
  cwd: nodeRoot,
  stdio: "inherit",
  env: injectLocalRuntimeSecretMasterKey(buildLocalRuntimeEnv(process.env)),
});
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
child.on("exit", (code) => { process.exitCode = code ?? 0; });
