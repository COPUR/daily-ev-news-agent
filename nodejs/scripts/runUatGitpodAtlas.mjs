#!/usr/bin/env node

import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const nodeRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function info(message) {
  console.log(`[uat-gitpod-atlas] ${message}`);
}

function fail(message) {
  console.error(`[uat-gitpod-atlas] ERROR: ${message}`);
  process.exit(1);
}

function normalizeBaseUrl(value) {
  const clean = String(value || "").trim().replace(/\/+$/, "");
  if (!clean) return "";
  if (/\/proxy\/\d+(\/.*)?$/i.test(clean)) return clean;
  return `${clean}/proxy/8000`;
}

function normalizeAtlasEndpoint(value) {
  const clean = String(value || "").trim().replace(/\/+$/, "");
  if (!clean) return "https://api.openai.com/v1/chat/completions";
  const lower = clean.toLowerCase();
  if (lower.includes("/v1/chat/completions")) return clean;
  if (lower.endsWith("/v1")) return `${clean}/chat/completions`;
  if (lower.includes("/v1/")) return clean;
  return `${clean}/v1/chat/completions`;
}

function run(cmd, args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: nodeRoot,
      env,
      stdio: "inherit",
      shell: false,
    });
    child.on("error", reject);
    child.on("exit", (code) => resolve(code ?? 1));
  });
}

async function main() {
  const gitpodInput = process.env.UAT_BASE_URL || process.env.GITPOD_WORKSPACE_URL || process.env.GITPOD_BASE_URL;
  const baseUrl = normalizeBaseUrl(gitpodInput);
  if (!baseUrl) {
    fail("Set UAT_BASE_URL or GITPOD_WORKSPACE_URL (example: https://<workspace>.gitpod.io)");
  }

  const atlasApiKey = String(process.env.ATLAS_API_KEY || process.env.OPENAI_API_KEY || "").trim();
  if (!atlasApiKey) {
    fail("Set ATLAS_API_KEY (or OPENAI_API_KEY) to run ChatGPT Atlas UAT.");
  }

  const atlasModel = String(process.env.ATLAS_MODEL || "gpt-4o-mini").trim();
  const atlasEndpoint = normalizeAtlasEndpoint(
    process.env.ATLAS_ENDPOINT_URL || process.env.UAT_LOCAL_LLM_ENDPOINT_URL || "https://api.openai.com",
  );

  info(`Target base URL: ${baseUrl}`);
  info(`Atlas endpoint: ${atlasEndpoint}`);
  info(`Atlas model: ${atlasModel}`);
  info("Running UAT with source isolation enabled for deterministic Gitpod pipeline timing...");

  const env = {
    ...process.env,
    UAT_BASE_URL: baseUrl,
    UAT_PIPELINE_TIMEOUT_SEC: process.env.UAT_PIPELINE_TIMEOUT_SEC || "360",
    UAT_DISABLE_EXISTING_SOURCES: process.env.UAT_DISABLE_EXISTING_SOURCES || "true",
    UAT_ALLOW_DRAFT_MUTATION: process.env.UAT_ALLOW_DRAFT_MUTATION || "false",
    UAT_ALLOW_CONFIG_MUTATION: process.env.UAT_ALLOW_CONFIG_MUTATION || "false",
    UAT_LOCAL_LLM_ENDPOINT_URL: atlasEndpoint,
    UAT_LOCAL_LLM_MODEL: atlasModel,
    UAT_LOCAL_LLM_API_KEY: atlasApiKey,
  };

  const exitCode = await run(process.execPath, ["scripts/runUatWorkflows.mjs"], env);
  if (exitCode !== 0) {
    process.exit(exitCode);
  }
  info("UAT finished successfully.");
}

main().catch((error) => {
  fail(String(error instanceof Error ? error.message : error));
});
