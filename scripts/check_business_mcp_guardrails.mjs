#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const mcpRoot = path.join(root, "nodejs", "src", "mcp");
const repositoryPath = path.join(root, "nodejs", "src", "infrastructure", "mongodb", "businessIntelligenceReadRepository.ts");
const codexConfigPath = path.join(root, ".codex", "config.toml");

const forbiddenMcpFragments = [
  "node:child_process",
  "node:fs",
  "axios",
  "playwright",
  "llmGateway",
  "connectors/",
  "eventing/",
  "newsPublishing",
  "platformAdmin",
  "runtimeAdmin",
  "scheduler",
  "xPublisher",
  "routes/",
];
const forbiddenExecutionPatterns = [
  /\bfetch\s*\(/,
  /\bexec(?:File|Sync)?\s*\(/,
  /\bspawn(?:Sync)?\s*\(/,
];
const mongoMutationPattern = /\.(?:create|insertMany|updateOne|updateMany|deleteOne|deleteMany|findOneAndUpdate|replaceOne|bulkWrite|save)\s*\(/;
const expectedTools = [
  "search_business_news",
  "get_daily_business_brief",
  "get_pipeline_business_report",
];
const expectedPrompts = [
  "daily_ev_ai_market_intelligence",
  "monitor_tesla_nvidia_battery_physical_ai",
];

function collectTypeScriptFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) return collectTypeScriptFiles(full);
    return entry.isFile() && entry.name.endsWith(".ts") ? [full] : [];
  });
}

const errors = [];
const mcpFiles = collectTypeScriptFiles(mcpRoot);
const mcpSource = mcpFiles.map((file) => fs.readFileSync(file, "utf8")).join("\n");
for (const fragment of forbiddenMcpFragments) {
  if (mcpSource.includes(fragment)) errors.push(`Forbidden MCP capability/import fragment: ${fragment}`);
}
for (const pattern of forbiddenExecutionPatterns) {
  if (pattern.test(mcpSource)) errors.push(`Forbidden MCP execution primitive: ${pattern}`);
}

const registeredTools = [...mcpSource.matchAll(/registerTool\(\s*["']([^"']+)["']/g)].map((match) => match[1]);
if (JSON.stringify(registeredTools) !== JSON.stringify(expectedTools)) {
  errors.push(`MCP tool allowlist mismatch: ${JSON.stringify(registeredTools)}`);
}
const registeredPrompts = [...mcpSource.matchAll(/registerPrompt\(\s*["']([^"']+)["']/g)].map((match) => match[1]);
if (JSON.stringify(registeredPrompts) !== JSON.stringify(expectedPrompts)) {
  errors.push(`MCP prompt allowlist mismatch: ${JSON.stringify(registeredPrompts)}`);
}
if (!mcpSource.includes("readOnlyHint: true") || !mcpSource.includes("destructiveHint: false")) {
  errors.push("MCP tools must retain read-only and non-destructive annotations.");
}

const repositorySource = fs.readFileSync(repositoryPath, "utf8");
if (mongoMutationPattern.test(repositorySource)) {
  errors.push("Business intelligence Mongo adapter contains a write method.");
}
if (repositorySource.includes('from "./models.js"') || mcpSource.includes('from "mongoose"')) {
  errors.push("Business intelligence MCP must not load the application-wide Mongoose model registry.");
}

const codexConfig = fs.readFileSync(codexConfigPath, "utf8");
for (const tool of expectedTools) {
  if (!codexConfig.includes(`"${tool}"`)) errors.push(`Codex MCP enabled_tools is missing ${tool}.`);
}
if (/\[mcp_servers\.daily_ev_business\.env\]/.test(codexConfig)) {
  errors.push("Codex MCP config must not persist environment values or credentials.");
}

if (errors.length) {
  console.error("Business intelligence MCP guardrail check failed:");
  for (const error of errors) console.error(`- ${error}`);
  process.exit(1);
}

console.log(JSON.stringify({
  mcpSourceFiles: mcpFiles.length,
  toolAllowlist: registeredTools,
  promptAllowlist: registeredPrompts,
  mongoWriteMethodsDetected: 0,
  applicationModelRegistryImports: 0,
  persistedMcpEnvironmentValues: 0,
}, null, 2));
console.log("Business intelligence MCP guardrail check passed.");
