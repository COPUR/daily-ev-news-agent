#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const mcpRoot = path.join(root, "nodejs", "src", "mcp");
const repositoryPath = path.join(root, "nodejs", "src", "infrastructure", "mongodb", "businessIntelligenceReadRepository.ts");
const codexConfigPath = path.join(root, ".codex", "config.toml");
const notificationPath = path.join(mcpRoot, "toolNotifications.ts");
const clientNotificationPath = path.join(root, "nodejs", "scripts", "mcpCliNotifications.mjs");
const rootAuthorizationPath = path.join(mcpRoot, "rootAuthorization.ts");
const clientRootsPath = path.join(root, "nodejs", "scripts", "mcpClientRoots.mjs");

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
const notificationSource = fs.readFileSync(notificationPath, "utf8");
const clientNotificationSource = fs.readFileSync(clientNotificationPath, "utf8");
const rootAuthorizationSource = fs.readFileSync(rootAuthorizationPath, "utf8");
const clientRootsSource = fs.readFileSync(clientRootsPath, "utf8");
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
for (const required of [
  "capabilities: { logging: {} }",
  "sendLoggingMessage",
  'method: "notifications/progress"',
  "_meta?.progressToken",
  "MCP_TOOL_NOTIFICATION_LIMIT = 32",
  "MCP progress must be strictly monotonic",
  "SAFE_DETAIL_KEYS",
]) {
  if (!mcpSource.includes(required)) errors.push(`Guarded MCP notification contract is missing: ${required}`);
}
for (const forbiddenField of ["sourceTitle", "sourceUrl", "rewrittenText", "articleId", "contentHash", "confirmation", "apiKey"]) {
  if (new RegExp(`\\b${forbiddenField}\\s*:`).test(notificationSource)) {
    errors.push(`MCP notification payload may expose forbidden field: ${forbiddenField}`);
  }
}
for (const required of [
  "LoggingMessageNotificationSchema",
  "onprogress",
  "resetTimeoutOnProgress: true",
  "maxTotalTimeout",
  "[REDACTED_CREDENTIAL]",
  "process.stderr.write",
]) {
  if (!clientNotificationSource.includes(required)) errors.push(`MCP CLI notification callback guard is missing: ${required}`);
}
for (const required of [
  "isGeneratedNewsAllowed",
  "getClientCapabilities()?.roots",
  "client.listRoots",
  "serverAllowedRoots.length === 0",
  "MAX_CLIENT_ROOTS = 32",
  "McpRootAuthorizationError",
]) {
  if (!rootAuthorizationSource.includes(required)) errors.push(`MCP Roots authorization guard is missing: ${required}`);
}
for (const required of ["ListRootsRequestSchema", "mcpRootsFromCsv", "installMcpClientRoots"]) {
  if (!clientRootsSource.includes(required)) errors.push(`MCP client Roots callback is missing: ${required}`);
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
  guardedLoggingNotifications: true,
  monotonicProgressNotifications: true,
  guardedClientCallbacks: true,
  notificationLimit: 32,
  rootAuthorization: "deny-by-default",
  clientRootLimit: 32,
  mongoWriteMethodsDetected: 0,
  applicationModelRegistryImports: 0,
  persistedMcpEnvironmentValues: 0,
}, null, 2));
console.log("Business intelligence MCP guardrail check passed.");
