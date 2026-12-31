import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  loadShardingReassessmentConfig,
  reassessMongoSharding,
  ShardingReassessmentError,
  type ShardingReassessmentRequest,
} from "../infrastructure/mongodb/shardingReassessment.js";

function buildDefaultDryRunRequest(collection: string, database: string): ShardingReassessmentRequest {
  return {
    database,
    collection,
    activationGates: {
      storageUtilizationPct: 5,
      storageSustainedDays: 0,
      retentionArchivalApplied: false,
      readSloBreachSustainedDays: 0,
      indexTuningAndVerticalScalingApplied: true,
      wiredTigerCacheEvictionPressure: false,
      writeSloBreachSustainedDays: 0,
      batchingRetentionVerticalScalingApplied: true,
      writeLoadTestReproduced: false,
    },
    querySampling: {
      samplesPerSecond: 5,
      windowHours: 24,
      teardownCommandPrepared: true,
    },
    analyzeShardKey: {
      sampleSize: 0,
      cardinality: 0,
      maxFrequencyShare: 1,
      monotonicity: "unknown",
      targetedReadPct: 0,
      targetedWritePct: 0,
    },
    existingUniqueIndexes: [],
    uniquenessMitigations: [],
    transactions: {
      readConcern: "snapshot",
      writeConcern: "majority",
      journal: true,
      maxCommitTimeMs: 15_000,
      crossShardSharePct: 0,
      coLocationStrategy: "Deferred until activation gates and query sampling complete.",
    },
    balancer: {
      activeWindowStartUtc: "01:00",
      activeWindowStopUtc: "05:00",
      chunkSizeMb: 128,
      autoSplitEnabled: true,
      maxReplicationLagSecondsBeforePause: 20,
      drainingRunbookRef: "docs/architecture/ADR-0023-MONGODB-SHARDING-REASSESSMENT-AND-ACTIVATION-GATES.md",
    },
    failback: {
      method: "isolated-snapshot-restore",
      backupChecksumVerified: true,
      reconciliationRequired: true,
      rpoSeconds: 0,
      rtoMinutes: 30,
      abortTriggers: [
        "p95 write latency > 250ms sustained for 10m",
        "replication lag > 30s or balancer stall > 15m",
      ],
    },
  };
}

function parseCliArgs(argv: readonly string[]): {
  collection: string;
  database: string;
  inputPath: string | null;
} {
  let collection = "cpo_comparison_lines";
  let database = "daily_ev_news_agent";
  let inputPath: string | null = null;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--dry-run") {
      continue;
    }
    if (token === "--collection") {
      const value = argv[++i];
      if (!value || value.startsWith("--")) {
        throw new ShardingReassessmentError("missing_cli_value", "--collection requires a collection name");
      }
      collection = value.trim();
      continue;
    }
    if (token === "--database") {
      const value = argv[++i];
      if (!value || value.startsWith("--")) {
        throw new ShardingReassessmentError("missing_cli_value", "--database requires a database name");
      }
      database = value.trim();
      continue;
    }
    if (token === "--input") {
      const value = argv[++i];
      if (!value || value.startsWith("--")) {
        throw new ShardingReassessmentError("missing_cli_value", "--input requires a JSON file path");
      }
      inputPath = value.trim();
      continue;
    }
    throw new ShardingReassessmentError("unknown_cli_flag", `Unsupported CLI flag: "${token}"`);
  }
  return { collection, database, inputPath };
}

export function runMongoShardingReassessmentCli(
  argv: readonly string[] = process.argv.slice(2),
  envVars: NodeJS.ProcessEnv = process.env,
): { exitCode: number; output: string } {
  try {
    const config = loadShardingReassessmentConfig(envVars);
    const { collection, database, inputPath } = parseCliArgs(argv);
    let request: ShardingReassessmentRequest;

    if (inputPath) {
      const raw = fs.readFileSync(path.resolve(inputPath), "utf8");
      try {
        request = JSON.parse(raw) as ShardingReassessmentRequest;
      } catch (parseError) {
        throw new ShardingReassessmentError(
          "invalid_input_json",
          `Failed to parse reassessment input JSON: ${parseError instanceof Error ? parseError.message : String(parseError)}`,
        );
      }
    } else {
      request = buildDefaultDryRunRequest(collection, database);
    }

    const decision = reassessMongoSharding(request, config);
    return {
      exitCode: 0,
      output: `${JSON.stringify(decision, null, 2)}\n`,
    };
  } catch (error) {
    const code = error instanceof ShardingReassessmentError ? error.code : "unexpected_error";
    const message = error instanceof Error ? error.message : String(error);
    return {
      exitCode: 1,
      output: `${JSON.stringify({ ok: false, code, error: message }, null, 2)}\n`,
    };
  }
}

function isCliEntrypoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fs.realpathSync(path.resolve(entry)) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isCliEntrypoint()) {
  const result = runMongoShardingReassessmentCli();
  const stream = result.exitCode === 0 ? process.stdout : process.stderr;
  stream.write(result.output);
  if (result.exitCode !== 0) {
    process.exitCode = result.exitCode;
  }
}
