#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, "..");

const CONTAINER_NAME = process.env.EVENTING_KAFKA_CONTAINER || "daily-ev-kafka";
const IMAGE = process.env.EVENTING_KAFKA_IMAGE || "docker.redpanda.com/redpandadata/redpanda:v24.3.7";
const KAFKA_PORT = process.env.EVENTING_KAFKA_PORT || "9092";

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd || PROJECT_ROOT,
    encoding: "utf-8",
    stdio: options.stdio || "pipe",
    shell: false,
  });
  return {
    ok: result.status === 0,
    status: result.status ?? 1,
    stdout: String(result.stdout || "").trim(),
    stderr: String(result.stderr || "").trim(),
  };
}

function requireOk(result, hint) {
  if (result.ok) return;
  const parts = [hint];
  if (result.stderr) parts.push(result.stderr);
  if (result.stdout) parts.push(result.stdout);
  throw new Error(parts.join("\n"));
}

function containerRunning() {
  const result = run("docker", ["ps", "--filter", `name=^/${CONTAINER_NAME}$`, "--format", "{{.Names}}"]);
  return result.ok && result.stdout === CONTAINER_NAME;
}

function containerExists() {
  const result = run("docker", ["ps", "-a", "--filter", `name=^/${CONTAINER_NAME}$`, "--format", "{{.Names}}"]);
  return result.ok && result.stdout === CONTAINER_NAME;
}

function readOutboxStats() {
  const runtimePath = path.join(PROJECT_ROOT, ".runtime", "eventing_engine.json");
  if (!fs.existsSync(runtimePath)) {
    return { path: runtimePath, exists: false };
  }
  const parsed = JSON.parse(fs.readFileSync(runtimePath, "utf-8"));
  const outbox = Array.isArray(parsed?.collections?.outboxEvents) ? parsed.collections.outboxEvents : [];
  const deadLetters = Array.isArray(parsed?.collections?.deadLetterEvents) ? parsed.collections.deadLetterEvents : [];
  const byStatus = {};
  for (const item of outbox) {
    const status = String(item?.status || "unknown");
    byStatus[status] = (byStatus[status] || 0) + 1;
  }
  const deadOpen = deadLetters.filter((item) => String(item?.status || "") === "dead").length;
  return {
    path: runtimePath,
    exists: true,
    totalOutboxEvents: outbox.length,
    byStatus,
    deadLetterOpen: deadOpen,
  };
}

function printEnvReadiness() {
  const envPath = path.join(PROJECT_ROOT, ".env");
  if (!fs.existsSync(envPath)) {
    console.log("env: missing .env (copy .env.example first)");
    return;
  }
  const content = fs.readFileSync(envPath, "utf-8");
  const map = new Map();
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const idx = trimmed.indexOf("=");
    if (idx < 0) continue;
    const key = trimmed.slice(0, idx).trim();
    const value = trimmed.slice(idx + 1).trim();
    map.set(key, value);
  }

  const checks = [
    ["EVENT_OUTBOX_ENABLED", "true"],
    ["EVENT_OUTBOX_DISPATCHER_ENABLED", "true"],
    ["EVENT_BROKER_PROVIDER", "kafka"],
    ["EVENT_BROKER_ROUTING_MODE", "policy"],
    ["EVENT_BROKER_GUARDRAIL_MODE", "strict"],
  ];

  const readiness = checks.map(([key, expected]) => {
    const current = String(map.get(key) || "");
    return { key, expected, current, ok: current.toLowerCase() === expected };
  });
  const kafkaTopics = String(map.get("EVENT_BROKER_KAFKA_TOPICS_CSV") || "");
  const kafkaBrokers = String(map.get("KAFKA_BROKERS_CSV") || "");

  console.log("env readiness:");
  for (const row of readiness) {
    console.log(`- ${row.key}: ${row.current || "<empty>"} ${row.ok ? "(ok)" : `(expected ${row.expected})`}`);
  }
  console.log(`- EVENT_BROKER_KAFKA_TOPICS_CSV: ${kafkaTopics || "<empty>"}`);
  console.log(`- KAFKA_BROKERS_CSV: ${kafkaBrokers || "<empty>"}`);
}

function startKafka() {
  if (containerRunning()) {
    console.log(`kafka: ${CONTAINER_NAME} already running`);
    return;
  }
  if (containerExists()) {
    const removed = run("docker", ["rm", "-f", CONTAINER_NAME]);
    requireOk(removed, "failed to remove existing kafka container");
  }
  const args = [
    "run",
    "-d",
    "--name",
    CONTAINER_NAME,
    "-p",
    `${KAFKA_PORT}:9092`,
    IMAGE,
    "redpanda",
    "start",
    "--overprovisioned",
    "--smp",
    "1",
    "--memory",
    "1G",
    "--reserve-memory",
    "0M",
    "--node-id",
    "0",
    "--check=false",
    "--kafka-addr",
    "PLAINTEXT://0.0.0.0:9092",
    "--advertise-kafka-addr",
    "PLAINTEXT://127.0.0.1:9092",
  ];
  const started = run("docker", args);
  requireOk(started, "failed to start kafka container");
  console.log(`kafka: started ${CONTAINER_NAME} (${started.stdout})`);
}

async function waitKafkaReady(maxAttempts = 40, delayMs = 500) {
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const probe = run("docker", ["exec", CONTAINER_NAME, "rpk", "topic", "list"]);
    if (probe.ok) {
      console.log(`kafka: ready after ${attempt} checks`);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  throw new Error("kafka did not become ready in time");
}

function stopKafka() {
  if (!containerExists()) {
    console.log(`kafka: ${CONTAINER_NAME} not present`);
    return;
  }
  const removed = run("docker", ["rm", "-f", CONTAINER_NAME]);
  requireOk(removed, "failed to stop kafka container");
  console.log(`kafka: stopped ${CONTAINER_NAME}`);
}

function printKafkaStatus() {
  const running = containerRunning();
  console.log(`kafka running: ${running ? "yes" : "no"}`);
  const stats = readOutboxStats();
  console.log("outbox stats:", JSON.stringify(stats, null, 2));
  printEnvReadiness();
}

function printTopics() {
  const result = run("docker", ["exec", CONTAINER_NAME, "rpk", "topic", "list"]);
  requireOk(result, "failed to list kafka topics");
  console.log(result.stdout);
}

function runNpmScript(script, extraArgs = []) {
  const args = ["run", script];
  if (extraArgs.length) {
    args.push("--", ...extraArgs);
  }
  const result = run("npm", args, { cwd: PROJECT_ROOT, stdio: "inherit" });
  requireOk(result, `npm ${script} failed`);
}

async function initLocal(options) {
  startKafka();
  await waitKafkaReady();
  runNpmScript("prisma:push");
  if (options.replayDead) {
    runNpmScript("eventing:dlq:replay", ["--limit=1000", "--requested-by=eventing-init", "--reason=local_init"]);
  }
  printKafkaStatus();
  printTopics();
}

function usage() {
  console.log("Usage: node scripts/eventing-local.mjs <up|down|status|topics|init> [--replay-dead]");
}

async function main() {
  const command = String(process.argv[2] || "status").trim().toLowerCase();
  const replayDead = process.argv.includes("--replay-dead");
  if (command === "up") {
    startKafka();
    await waitKafkaReady();
    return;
  }
  if (command === "down") {
    stopKafka();
    return;
  }
  if (command === "status") {
    printKafkaStatus();
    return;
  }
  if (command === "topics") {
    printTopics();
    return;
  }
  if (command === "init") {
    await initLocal({ replayDead });
    return;
  }
  usage();
  process.exitCode = 1;
}

main().catch((error) => {
  console.error(`eventing-local failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
