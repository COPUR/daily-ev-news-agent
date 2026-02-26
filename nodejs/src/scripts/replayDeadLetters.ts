import { eventOutboxRepository } from "../services/eventing/outbox.js";

type Options = {
  eventId: string | null;
  topic: string | null;
  limit: number;
  requestedBy: string;
  reason: string | null;
  resetAttempts: boolean;
  listOnly: boolean;
  includeAudit: boolean;
};

function parseArgs(argv: string[]): Options {
  let eventId: string | null = null;
  let topic: string | null = null;
  let limit = 25;
  let requestedBy = "cli";
  let reason: string | null = null;
  let resetAttempts = true;
  let listOnly = false;
  let includeAudit = false;

  for (const token of argv) {
    if (token === "--list") {
      listOnly = true;
      continue;
    }
    if (token === "--include-audit") {
      includeAudit = true;
      continue;
    }
    if (token === "--keep-attempts") {
      resetAttempts = false;
      continue;
    }
    if (token.startsWith("--event-id=")) {
      const value = token.slice("--event-id=".length).trim();
      eventId = value || null;
      continue;
    }
    if (token.startsWith("--topic=")) {
      const value = token.slice("--topic=".length).trim();
      topic = value || null;
      continue;
    }
    if (token.startsWith("--limit=")) {
      const value = Number(token.slice("--limit=".length).trim());
      if (Number.isFinite(value)) {
        limit = Math.max(1, Math.min(Math.floor(value), 1000));
      }
      continue;
    }
    if (token.startsWith("--requested-by=")) {
      const value = token.slice("--requested-by=".length).trim();
      requestedBy = value || requestedBy;
      continue;
    }
    if (token.startsWith("--reason=")) {
      const value = token.slice("--reason=".length).trim();
      reason = value || null;
      continue;
    }
  }

  return { eventId, topic, limit, requestedBy, reason, resetAttempts, listOnly, includeAudit };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const output: Record<string, unknown> = {
    startedAt: new Date().toISOString(),
    mode: options.listOnly ? "list" : options.eventId ? "single_replay" : "batch_replay",
    options,
  };

  if (options.listOnly) {
    output.deadLetters = await eventOutboxRepository.listDeadLetters({
      topic: options.topic || undefined,
      status: "all",
      limit: options.limit,
    });
  } else if (options.eventId) {
    output.result = await eventOutboxRepository.replayDeadLetter(options.eventId, {
      requestedBy: options.requestedBy,
      reason: options.reason || undefined,
      resetAttempts: options.resetAttempts,
    });
  } else {
    output.result = await eventOutboxRepository.replayDeadLetters({
      topic: options.topic || undefined,
      limit: options.limit,
      requestedBy: options.requestedBy,
      reason: options.reason || undefined,
      resetAttempts: options.resetAttempts,
    });
  }

  if (options.includeAudit) {
    output.audit = await eventOutboxRepository.listDeadLetterReplayAudit({
      eventId: options.eventId || undefined,
      limit: options.limit,
    });
  }

  output.stats = await eventOutboxRepository.getStats();
  output.finishedAt = new Date().toISOString();
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
}

const entrypointArg = process.argv[1] || "";
if (entrypointArg.endsWith("replayDeadLetters.ts") || entrypointArg.endsWith("replayDeadLetters.js")) {
  main().catch((error) => {
    process.stderr.write(`eventing:dlq:replay failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}

