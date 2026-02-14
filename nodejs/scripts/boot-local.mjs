#!/usr/bin/env node
/**
 * boot-local.mjs
 *
 * Local-first bootstrap script for the Node.js app:
 * - Ensures `.env` exists (copies from `.env.example` if missing)
 * - Installs dependencies (if `node_modules` missing)
 * - Generates Prisma client, pushes schema, seeds default sources
 * - Starts the API server (serves the dashboard at /dashboard/)
 *
 * Notes:
 * - Prisma resolves relative SQLite URLs relative to `./prisma/schema.prisma`.
 *   This script mirrors that behavior so it does not accidentally create a second DB.
 * - If an older/buggy DB exists under `./prisma/prisma/data/ev_news_node.db` and the
 *   standard DB is empty, this script will copy it into `./prisma/data/ev_news_node.db`.
 */

import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const NODEJS_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
process.chdir(NODEJS_ROOT);

function info(message) {
  // eslint-disable-next-line no-console
  console.log(`[boot] ${message}`);
}

function fail(message) {
  // eslint-disable-next-line no-console
  console.error(`[boot] ERROR: ${message}`);
  process.exit(1);
}

function npmCmd() {
  return process.platform === "win32" ? "npm.cmd" : "npm";
}

function safeStat(filePath) {
  try {
    return fs.statSync(filePath);
  } catch {
    return null;
  }
}

function parseDotEnv(filePath) {
  const result = {};
  const raw = fs.readFileSync(filePath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const idx = trimmed.indexOf("=");
    if (idx < 0) continue;
    const key = trimmed.slice(0, idx).trim();
    const value = trimmed.slice(idx + 1).trim();
    result[key] = value;
  }
  return result;
}

function ensureEnvFile() {
  const envPath = path.join(NODEJS_ROOT, ".env");
  if (fs.existsSync(envPath)) return envPath;

  const examplePath = path.join(NODEJS_ROOT, ".env.example");
  if (!fs.existsSync(examplePath)) {
    fail("Missing .env.example. Cannot bootstrap environment.");
  }

  fs.copyFileSync(examplePath, envPath);
  info("Created .env from .env.example (edit it for secrets/config as needed).");
  return envPath;
}

function sqliteUrlToFsPath(databaseUrl) {
  if (!databaseUrl || !databaseUrl.startsWith("file:")) return null;
  const ref = databaseUrl.slice("file:".length);
  // Prisma accepts: file:./relative.db, file:relative.db, file:/abs/path.db
  if (ref.startsWith("/")) return ref;
  // Prisma resolves relative SQLite URLs relative to the schema directory
  // (`./prisma/schema.prisma`), not the current working directory.
  // Keep this aligned so we don't accidentally create a second DB at the wrong path.
  const schemaDir = path.join(NODEJS_ROOT, "prisma");
  return path.resolve(schemaDir, ref);
}

function pickDatabaseOverride(dotEnv) {
  // Prefer `.env` for local-first consistency (avoids surprises from stale exported env vars).
  // Still allow an explicit env override when `.env` does not specify a value.
  const configuredUrl = dotEnv.DATABASE_URL || process.env.DATABASE_URL || "file:./data/ev_news_node.db";
  const configuredPath = sqliteUrlToFsPath(configuredUrl);

  // Legacy/buggy path created by older bootstrap logic.
  // If it exists but the standard DB is empty, migrate it into the standard location.
  const standardUrl = "file:./data/ev_news_node.db";
  const standardPath = sqliteUrlToFsPath(standardUrl);
  const nestedBugUrl = "file:./prisma/data/ev_news_node.db";
  const nestedBugPath = sqliteUrlToFsPath(nestedBugUrl);

  const configuredStat = configuredPath ? safeStat(configuredPath) : null;

  // If the configured DB exists and has data, prefer it.
  if (configuredStat && configuredStat.size > 0) {
    return { databaseUrl: configuredUrl, envOverrides: {} };
  }

  const standardStat = standardPath ? safeStat(standardPath) : null;
  const nestedBugStat = nestedBugPath ? safeStat(nestedBugPath) : null;

  // If the standard DB is missing/empty but a nested-bug DB exists, migrate it.
  if ((!standardStat || standardStat.size === 0) && nestedBugStat && nestedBugStat.size > 0 && standardPath) {
    fs.mkdirSync(path.dirname(standardPath), { recursive: true });
    fs.copyFileSync(nestedBugPath, standardPath);
    info(
      `Migrated legacy DB from ${path.relative(NODEJS_ROOT, nestedBugPath)} to ${path.relative(NODEJS_ROOT, standardPath)}.`,
    );
    info(`Using DATABASE_URL=${standardUrl} for this run.`);
    return { databaseUrl: standardUrl, envOverrides: { DATABASE_URL: standardUrl } };
  }

  // If a nested-bug URL is configured, warn because Prisma will resolve it under `./prisma/prisma/...`.
  if (String(configuredUrl).includes("/prisma/data/")) {
    info(`Warning: DATABASE_URL=${configuredUrl} will create/use a nested DB under ./prisma/prisma/.`);
    info(`Recommended: DATABASE_URL=${standardUrl} (stored at ./prisma/data/ev_news_node.db).`);
  }

  // Otherwise use the configured URL (and create directories if needed during prisma push).
  return { databaseUrl: configuredUrl, envOverrides: {} };
}

function hasCurl() {
  try {
    const res = spawnSync("curl", ["--version"], { stdio: "ignore" });
    return res.status === 0;
  } catch {
    return false;
  }
}

function curlGet(url, { timeoutSeconds = 2 } = {}) {
  try {
    const res = spawnSync("curl", ["-fsS", "--max-time", String(timeoutSeconds), url], { encoding: "utf8" });
    if (res.status !== 0) return null;
    return res.stdout || "";
  } catch {
    return null;
  }
}

async function httpJson(url, { method = "GET", timeoutMs = 2000 } = {}) {
  return await new Promise((resolve, reject) => {
    const request = http.request(
      url,
      { method, timeout: timeoutMs },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => {
          const body = Buffer.concat(chunks).toString("utf8");
          resolve({ statusCode: response.statusCode || 0, body });
        });
      },
    );
    request.on("timeout", () => {
      request.destroy(new Error("timeout"));
    });
    request.on("error", reject);
    request.end();
  });
}

async function isApiHealthy(baseUrl) {
  // Prefer curl when available: more robust across locked-down Node runtimes.
  if (hasCurl()) {
    const body = curlGet(`${baseUrl}/health`, { timeoutSeconds: 2 });
    if (!body) return false;
    return body.includes("\"status\":\"ok\"") || body.includes("\"status\": \"ok\"");
  }

  try {
    const { statusCode, body } = await httpJson(`${baseUrl}/health`, { timeoutMs: 1200 });
    if (statusCode !== 200) return false;
    return body.includes("\"status\":\"ok\"") || body.includes("\"status\": \"ok\"");
  } catch (error) {
    // If the runtime blocks outbound sockets, treat as not-healthy and continue.
    // (In normal local runs, this should not happen.)
    if (error && typeof error === "object" && "code" in error && error.code === "EPERM") return false;
    return false;
  }
}

function runCommand(command, args, { env = process.env, stdio = "inherit" } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio, shell: false });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} ${args.join(" ")} exited with code ${code}`));
    });
  });
}

function isPortListening(port) {
  try {
    const res = spawnSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN"], { encoding: "utf8" });
    if (res.status !== 0) return false;
    const lines = String(res.stdout || "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    // `lsof` prints a header line; we want at least one process line.
    return lines.length >= 2;
  } catch {
    return false;
  }
}

async function main() {
  const nodeMajor = Number((process.versions.node || "0").split(".")[0]);
  if (!Number.isFinite(nodeMajor) || nodeMajor < 20) {
    fail(`Node.js 20+ is required. Detected: ${process.versions.node}`);
  }

  const envPath = ensureEnvFile();
  const dotEnv = parseDotEnv(envPath);

  const appPort = Number(process.env.APP_PORT || dotEnv.APP_PORT || 8000);
  const baseUrl = `http://127.0.0.1:${appPort}`;

  // If already running, do not attempt a second server start.
  if (isPortListening(appPort)) {
    info(`Port ${appPort} already has a listener. If this is the API, use:`);
    info(`API health: ${baseUrl}/health`);
    info(`Dashboard: ${baseUrl}/dashboard/`);
    info("If this is not the API, stop the process using this port or change APP_PORT in .env, then re-run.");
    return;
  }

  if (await isApiHealthy(baseUrl)) {
    info(`API already running: ${baseUrl}/health`);
    info(`Dashboard: ${baseUrl}/dashboard/`);
    return;
  }

  const { databaseUrl, envOverrides } = pickDatabaseOverride(dotEnv);
  const dbFsPath = sqliteUrlToFsPath(databaseUrl);
  if (dbFsPath) {
    fs.mkdirSync(path.dirname(dbFsPath), { recursive: true });
  }

  const mergedEnv = { ...process.env, ...envOverrides };

  if (!fs.existsSync(path.join(NODEJS_ROOT, "node_modules"))) {
    info("Installing dependencies (node_modules missing) ...");
    await runCommand(npmCmd(), ["install"], { env: mergedEnv });
  }

  info("Preparing database (prisma generate + db push + seed) ...");
  await runCommand(npmCmd(), ["run", "prisma:generate"], { env: mergedEnv });
  await runCommand(npmCmd(), ["run", "prisma:push"], { env: mergedEnv });
  await runCommand(npmCmd(), ["run", "seed"], { env: mergedEnv });

  info("Starting API server (dev) ...");
  const dev = spawn(npmCmd(), ["run", "dev"], { env: mergedEnv, stdio: "inherit", shell: false });

  const shutdown = () => {
    if (dev.killed) return;
    dev.kill("SIGINT");
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  // Poll health so the user gets a clear "ready" signal even in dev mode.
  for (let i = 0; i < 50; i++) {
    if (await isApiHealthy(baseUrl)) {
      info(`API healthy: ${baseUrl}/health`);
      info(`Dashboard: ${baseUrl}/dashboard/`);
      break;
    }
    await new Promise((r) => setTimeout(r, 200));
  }

  await new Promise((resolve) => {
    dev.on("exit", resolve);
  });
}

main().catch((error) => {
  fail(error?.message || String(error));
});
