#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const mcpRoot = path.join(root, "nodejs", "src", "pipelineMcp");
const mcpPath = path.join(mcpRoot, "pipelineOperationsMcp.ts");
const runtimePath = path.join(mcpRoot, "pipelineOperationsRuntime.ts");
const servicePath = path.join(root, "nodejs", "src", "services", "pipelineOperations", "service.ts");
const dispatcherPath = path.join(root, "nodejs", "src", "services", "pipelineOperations", "dispatcher.ts");
const dispatcherRuntimePath = path.join(root, "nodejs", "src", "services", "pipelineOperations", "runtime.ts");
const repositoryPath = path.join(root, "nodejs", "src", "infrastructure", "mongodb", "pipelineOperationsRepository.ts");
const modelsPath = path.join(root, "nodejs", "src", "infrastructure", "mongodb", "models.ts");
const notificationPath = path.join(root, "nodejs", "src", "mcp", "toolNotifications.ts");
const configPath = path.join(root, ".codex", "config.toml");
const launcherPath = path.join(root, "scripts", "mcp-pipeline-operations.sh");

const mcpSource = fs.readFileSync(mcpPath, "utf8");
const runtimeSource = fs.readFileSync(runtimePath, "utf8");
const serviceSource = fs.readFileSync(servicePath, "utf8");
const dispatcherSource = fs.readFileSync(dispatcherPath, "utf8");
const dispatcherRuntimeSource = fs.readFileSync(dispatcherRuntimePath, "utf8");
const repositorySource = fs.readFileSync(repositoryPath, "utf8");
const modelsSource = fs.readFileSync(modelsPath, "utf8");
const notificationSource = fs.readFileSync(notificationPath, "utf8");
const config = fs.readFileSync(configPath, "utf8");
const launcher = fs.readFileSync(launcherPath, "utf8");
const errors = [];

const expectedTools = [
  "preview_pipeline_run",
  "trigger_ingestion_pipeline",
  "get_pipeline_run_status",
  "retry_failed_sources",
];
const registered = [...mcpSource.matchAll(/registerTool\(\s*["']([^"']+)["']/g)].map((match) => match[1]);
if (JSON.stringify(registered) !== JSON.stringify(expectedTools)) {
  errors.push(`Pipeline operations MCP tool allowlist mismatch: ${JSON.stringify(registered)}`);
}

const forbiddenMcpImports = [
  "node:child_process",
  "node:fs",
  "axios",
  "openai",
  "@anthropic-ai/sdk",
  "playwright",
  "services/pipeline.js",
  "services/scheduler",
  "services/runtimeAdmin",
  "services/eventing/broker",
  "routes/",
];
for (const fragment of forbiddenMcpImports) {
  if (mcpSource.includes(fragment)) errors.push(`Forbidden direct MCP capability/import: ${fragment}`);
}
for (const pattern of [/\bfetch\s*\(/, /\bexec(?:File|Sync)?\s*\(/, /\bspawn(?:Sync)?\s*\(/]) {
  if (pattern.test(mcpSource)) errors.push(`Forbidden MCP execution primitive: ${pattern}`);
}

for (const required of [
  "elicitInput",
  'mode: "form"',
  "acknowledgeIngestionOnly",
  "confirmationPhrase",
  "prepareMutation",
  "authorize()",
  "capabilities: { logging: {} }",
]) {
  if (!mcpSource.includes(required)) errors.push(`MCP mutation guard is missing: ${required}`);
}
for (const required of [
  '"pipeline.trigger.awaiting_human"',
  '"pipeline.retry.awaiting_human"',
  'method: "notifications/progress"',
  "MCP_TOOL_NOTIFICATION_LIMIT = 32",
]) {
  if (!(mcpSource + notificationSource).includes(required)) errors.push(`MCP notification guard is missing: ${required}`);
}

for (const required of [
  "authorizeBearerToken(operatorToken)",
  "PIPELINE_MCP_OPERATOR_TOKEN is required",
  "PIPELINE_OPERATION_SCOPE",
  "MONGODB_REQUIRE_REPLICA_SET",
]) {
  if (!runtimeSource.includes(required)) errors.push(`Local operator authorization guard is missing: ${required}`);
}
if (/PIPELINE_MCP_OPERATOR_TOKEN\s*=/.test(config) || /PIPELINE_MCP_OPERATOR_TOKEN=[^"'}\n]+/.test(launcher)) {
  errors.push("Pipeline operator token must never be persisted in Codex config or the launcher.");
}

for (const required of [
  "withMongoTransaction",
  "PipelineOperationCommandModel.create",
  "PipelineOperationAuditModel.create",
  "EventOutboxModel.create",
  'status: "dispatched"',
  "pipeline_sources_unavailable",
  "findIdempotentCommand",
]) {
  if (!repositorySource.includes(required)) errors.push(`Transactional command guard is missing: ${required}`);
}
for (const forbidden of ["SourceModel.update", "SourceModel.delete", "PipelineRunModel.create"]) {
  if (repositorySource.includes(forbidden)) errors.push(`Pipeline command repository has forbidden direct mutation: ${forbidden}`);
}
for (const required of [
  "partialFilterExpression: { active: true }",
  "actorId: 1, operation: 1, idempotencyKey: 1",
  'collection: "pipeline_operation_audit"',
]) {
  if (!modelsSource.includes(required)) errors.push(`MongoDB concurrency/audit guard is missing: ${required}`);
}
for (const required of [
  "PIPELINE_OPERATION_MAX_SOURCES = 20",
  "PIPELINE_OPERATION_COOLDOWN_SECONDS = 300",
  "PIPELINE_OPERATION_RATE_LIMIT_PER_HOUR = 6",
  "pipeline_retry_sources_immutable",
  "confirmationHash",
]) {
  if (!(serviceSource + fs.readFileSync(path.join(root, "nodejs", "src", "services", "pipelineOperations", "types.ts"), "utf8")).includes(required)) {
    errors.push(`Application policy guard is missing: ${required}`);
  }
}
if (!dispatcherRuntimeSource.includes("runPipelineWithAcceptance") || !dispatcherRuntimeSource.includes("skipPublishing: true")) {
  errors.push("Only the application dispatcher may start a stable ingestion-only pipeline run.");
}
if (mcpSource.includes("runPipelineWithAcceptance") || serviceSource.includes("runPipelineWithAcceptance")) {
  errors.push("MCP or application policy service directly imports pipeline execution.");
}
if (!dispatcherSource.includes("recoverStaleClaims") || !dispatcherSource.includes("reconcileRuns")) {
  errors.push("Dispatcher crash reconciliation is missing.");
}

for (const tool of expectedTools) {
  if (!config.includes(`"${tool}"`)) errors.push(`Codex pipeline MCP config is missing ${tool}.`);
}
if (!config.includes("[mcp_servers.daily_ev_pipeline_ops]") || !config.includes('default_tools_approval_mode = "writes"')) {
  errors.push("Codex pipeline MCP local registration or write approval mode is missing.");
}
if (/\[mcp_servers\.daily_ev_pipeline_ops\.env\]/.test(config)) {
  errors.push("Pipeline MCP config must not persist environment values or credentials.");
}

if (errors.length) {
  console.error("Pipeline operations MCP guardrail check failed:");
  for (const error of errors) console.error(`- ${error}`);
  process.exit(1);
}

console.log(JSON.stringify({
  toolAllowlist: registered,
  localStdioOnly: true,
  internalOperatorTokenRequired: true,
  serverOwnedScope: "pipeline:execute",
  humanFormElicitation: true,
  transactionalReceiptAuditOutbox: true,
  eventGatedDispatcher: true,
  singleActiveManualRun: true,
  maxSources: 20,
  publishingDisabled: true,
  persistedCredentialValues: 0,
}, null, 2));
console.log("Pipeline operations MCP guardrail check passed.");
