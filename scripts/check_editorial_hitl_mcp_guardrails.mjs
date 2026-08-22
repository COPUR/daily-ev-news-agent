#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const mcpRoot = path.join(root, "nodejs", "src", "editorialMcp");
const serviceRoot = path.join(root, "nodejs", "src", "services", "xApproval");
const repositoryPath = path.join(root, "nodejs", "src", "infrastructure", "mongodb", "xApprovalRepository.ts");
const configPath = path.join(root, ".codex", "config.toml");

function sourceFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.isFile() && entry.name.endsWith(".ts") ? [full] : [];
  });
}

const mcpFiles = sourceFiles(mcpRoot);
const domainMcpFiles = mcpFiles.filter((file) => !file.endsWith("editorialHitlRuntime.ts"));
const guardedSource = [...domainMcpFiles, ...sourceFiles(serviceRoot), repositoryPath]
  .map((file) => fs.readFileSync(file, "utf8"))
  .join("\n");
const mcpSource = mcpFiles.map((file) => fs.readFileSync(file, "utf8")).join("\n");
const repositorySource = fs.readFileSync(repositoryPath, "utf8");
const httpSource = fs.readFileSync(path.join(mcpRoot, "editorialHitlHttpRuntime.ts"), "utf8");
const runtimeSource = fs.readFileSync(path.join(mcpRoot, "editorialHitlRuntime.ts"), "utf8");
const config = fs.readFileSync(configPath, "utf8");
const errors = [];
const forbidden = [
  "node:child_process",
  "node:fs",
  "axios",
  "@anthropic-ai/sdk",
  "services/llmGateway",
  "newsPublishing/agent",
  "openai",
  "playwright",
  "@xdevplatform/xdk",
  "xPublisher",
  "publishApprovedNews",
  "postDocumentToX",
  "routes/",
  "eventing/",
  "platformAdmin",
  "runtimeAdmin",
  "scheduler",
];
for (const fragment of forbidden) {
  if (guardedSource.includes(fragment)) errors.push(`Forbidden editorial MCP capability/import: ${fragment}`);
}
for (const pattern of [/\bfetch\s*\(/, /\bexec(?:File|Sync)?\s*\(/, /\bspawn(?:Sync)?\s*\(/]) {
  if (pattern.test(guardedSource)) errors.push(`Forbidden editorial MCP execution primitive: ${pattern}`);
}

const expectedTools = [
  "list_tesla_x_approval_queue",
  "prepare_tesla_x_drafts",
  "review_tesla_x_draft",
  "publish_tesla_x_draft",
];
const registered = [...mcpSource.matchAll(/registerTool\(\s*["']([^"']+)["']/g)].map((match) => match[1]);
if (JSON.stringify(registered) !== JSON.stringify(expectedTools)) {
  errors.push(`Editorial MCP tool allowlist mismatch: ${JSON.stringify(registered)}`);
}
const elicitationCount = (mcpSource.match(/elicitInput/g) || []).length;
if (elicitationCount < 2) errors.push("Editorial review and publication must each require MCP form elicitation.");
const publishingTools = registered.filter((tool) => /publish|post.*x/i.test(tool));
if (JSON.stringify(publishingTools) !== JSON.stringify(["publish_tesla_x_draft"])) {
  errors.push(`Editorial MCP publishing allowlist mismatch: ${JSON.stringify(publishingTools)}`);
}
if (!mcpSource.includes("destructiveHint: true") || !mcpSource.includes("openWorldHint: true")) {
  errors.push("The X publication tool must declare destructive and open-world annotations.");
}
if (!mcpSource.includes("xApprovalPublishConfirmationPhrase") || !mcpSource.includes("Content SHA-256")) {
  errors.push("X publication must bind human confirmation to immutable content hash evidence.");
}
for (const required of [
  "server.server.createMessage",
  "getClientCapabilities()?.sampling",
  "EDITORIAL_MCP_SAMPLING_MAX_TOKENS = 900",
  'includeContext: "none"',
  'tool_use: "forbidden"',
]) {
  if (!mcpSource.includes(required)) errors.push(`Editorial MCP Sampling guard is missing: ${required}`);
}
for (const forbiddenRuntimeFragment of ["XPostRewriteAgent", "llmGateway", "EDITORIAL_MCP_MODEL", "LOCAL_LLM_BASE_URL"]) {
  if (runtimeSource.includes(forbiddenRuntimeFragment)) {
    errors.push(`Editorial MCP server runtime retains forbidden model-provider authority: ${forbiddenRuntimeFragment}`);
  }
}
if (!guardedSource.includes("activateForPublishing") || !guardedSource.includes('status: "posting"')) {
  errors.push("X publication must use a conditional posting-state transition.");
}
for (const required of [
  "requireBearerAuth",
  "McpOidcTokenVerifier",
  "EDITORIAL_MCP_OAUTH_AUDIENCE",
  "publicUrl.protocol !== \"https:\"",
  'mode: "oauth_http"',
]) {
  if (!httpSource.includes(required)) errors.push(`Remote editorial MCP guard is missing: ${required}`);
}
if (!guardedSource.includes('status: "pending_approval"')) errors.push("Prepared records must enter pending_approval state.");
if (/\.(?:deleteOne|deleteMany|bulkWrite|replaceOne)\s*\(/.test(repositorySource)) {
  errors.push("Editorial MCP repository contains a forbidden destructive MongoDB operation.");
}
if (!repositorySource.includes('status: "pending_approval"') || !repositorySource.includes("approvalHistory")) {
  errors.push("Editorial persistence must retain pending state and append-only approval history.");
}
for (const tool of expectedTools) {
  if (!config.includes(`"${tool}"`)) errors.push(`Codex editorial MCP config is missing ${tool}.`);
}
if (/\[mcp_servers\.daily_ev_editorial_hitl\.env\]/.test(config)) {
  errors.push("Editorial MCP config must not persist credential-bearing environment values.");
}
for (const providerSetting of ["EDITORIAL_MCP_MODEL", "LOCAL_LLM_BASE_URL", "OPENAI_API_KEY", "XAI_API_KEY"]) {
  if (config.includes(providerSetting)) {
    errors.push(`Editorial MCP server config must not own client sampling provider setting: ${providerSetting}`);
  }
}

if (errors.length) {
  console.error("Editorial HITL MCP guardrail check failed:");
  for (const error of errors) console.error(`- ${error}`);
  process.exit(1);
}

console.log(JSON.stringify({
  toolAllowlist: registered,
  formElicitationRequired: true,
  humanElicitations: elicitationCount,
  clientControlledSampling: true,
  samplingMaxTokens: 900,
  publishingTools: publishingTools.length,
  destructiveMongoOperations: 0,
  persistedEnvironmentValues: 0,
}, null, 2));
console.log("Editorial HITL MCP guardrail check passed.");
