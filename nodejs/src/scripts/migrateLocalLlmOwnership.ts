import crypto from "node:crypto";
import { env } from "../config/env.js";
import {
  connectToDatabase,
  disconnectFromDatabase,
  withMongoTransaction,
} from "../infrastructure/mongodb/connection.js";
import { migrateLegacyLocalLlmOwnership } from "../infrastructure/mongodb/localLlmOwnershipMigration.js";
import { DataMigrationRunModel } from "../infrastructure/mongodb/models.js";
import {
  deriveLocalLlmOwnerId,
  LOCAL_LLM_SINGLE_OPERATOR_OWNER_ID,
} from "../services/llmGateway/ownership.js";
import { normalizeOidcIssuer } from "../security/oidcSecurityPolicy.js";

const MIGRATION_NAME = "local-llm-owner-partition-v1";

function optionValue(name: string): string | null {
  const indexes = process.argv
    .map((value, index) => value === name ? index : -1)
    .filter((index) => index >= 0);
  if (indexes.length > 1) throw new Error(`${name} may be provided only once`);
  if (indexes.length === 0) return null;
  const value = process.argv[indexes[0] + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} requires a value`);
  return value;
}

function targetOwnerId(): string {
  const allowed = new Set([
    "--confirm-owner-assignment",
    "--local-operator",
    "--issuer",
    "--client-id",
    "--subject",
  ]);
  for (let index = 2; index < process.argv.length; index += 1) {
    const value = process.argv[index];
    if (!value.startsWith("--")) continue;
    if (!allowed.has(value)) throw new Error(`Unknown migration option: ${value}`);
  }
  if (!process.argv.includes("--confirm-owner-assignment")) {
    throw new Error("Refusing migration without --confirm-owner-assignment");
  }
  const localOperator = process.argv.includes("--local-operator");
  const issuerRaw = optionValue("--issuer");
  const clientId = optionValue("--client-id");
  const subject = optionValue("--subject");
  const oauthParts = [issuerRaw, clientId, subject].filter(Boolean).length;
  if (localOperator && oauthParts > 0) {
    throw new Error("Choose either --local-operator or the OAuth owner options, not both");
  }
  if (localOperator) return LOCAL_LLM_SINGLE_OPERATOR_OWNER_ID;
  if (oauthParts !== 3) {
    throw new Error("OAuth migration requires --issuer, --client-id, and --subject");
  }
  const issuer = normalizeOidcIssuer(issuerRaw!, {
    allowHttpLoopback: env.NODE_ENV !== "production",
  });
  return deriveLocalLlmOwnerId({ issuer, clientId: clientId!, subject: subject! });
}

async function main(): Promise<void> {
  const ownerId = targetOwnerId();
  const id = `${MIGRATION_NAME}:${crypto.randomUUID()}`;
  const startedAt = new Date();
  const descriptorSha256 = crypto
    .createHash("sha256")
    .update(JSON.stringify({ migration: MIGRATION_NAME, ownerId }), "utf8")
    .digest("hex");
  await connectToDatabase();
  await DataMigrationRunModel.create({
    id,
    sourceFiles: ["local_llm_prompt_runs", "local_llm_chat_sessions"],
    sourceSha256: descriptorSha256,
    status: "running",
    counts: {},
    errorMessages: [],
    startedAt,
    finishedAt: null,
  });
  try {
    const result = await withMongoTransaction(async (session) => {
      const counts = await migrateLegacyLocalLlmOwnership(ownerId, { session });
      await DataMigrationRunModel.updateOne(
        { id, status: "running" },
        {
          $set: {
            status: "completed",
            counts: { targetOwnerId: ownerId, ...counts },
            finishedAt: new Date(),
          },
        },
        { session },
      );
      return counts;
    });
    process.stdout.write(`${JSON.stringify({ ok: true, migrationId: id, targetOwnerId: ownerId, ...result }, null, 2)}\n`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await DataMigrationRunModel.updateOne(
      { id, status: "running" },
      { $set: { status: "failed", errorMessages: [message.slice(0, 500)], finishedAt: new Date() } },
    ).catch(() => undefined);
    throw error;
  } finally {
    await disconnectFromDatabase();
  }
}

main().catch(async (error) => {
  process.stderr.write(`mongo:migrate:local-llm-ownership failed: ${error instanceof Error ? error.message : String(error)}\n`);
  await disconnectFromDatabase().catch(() => undefined);
  process.exitCode = 1;
});
