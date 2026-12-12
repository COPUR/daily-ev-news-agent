import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { connectToDatabase, disconnectFromDatabase } from "../infrastructure/mongodb/connection.js";
import type { SocialProviderId } from "../services/socialVault/ports.js";
import { ALL_SOCIAL_PROVIDERS } from "../services/socialVault/ports.js";
import { socialVaultService, type SocialVaultService } from "../services/socialVault/index.js";

function parseEnvContent(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || !trimmed.includes("=")) continue;
    const idx = trimmed.indexOf("=");
    const key = trimmed.slice(0, idx).trim();
    let value = trimmed.slice(idx + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (key) out[key] = value;
  }
  return out;
}

export async function importVaultSecretsFromEnv(args: {
  vault: SocialVaultService;
  providerId?: SocialProviderId;
  tokensFilePath?: string;
  actorOpId?: string;
  log?: (line: string) => void;
}) {
  const providerId = args.providerId ?? "x";
  const actorOpId = args.actorOpId ?? "op_cli_migration";
  let parsed: Record<string, string> = {};

  if (args.tokensFilePath) {
    const stat = fs.statSync(args.tokensFilePath);
    if ((stat.mode & 0o077) !== 0) {
      throw new Error(`Refusing insecure tokens file permissions (${(stat.mode & 0o777).toString(8)}); require chmod 0600`);
    }
    const raw = fs.readFileSync(args.tokensFilePath, "utf8");
    parsed = parseEnvContent(raw);
  } else {
    for (const key of [
      "TWITTER_OAUTH2_CLIENT_ID",
      "TWITTER_OAUTH2_CLIENT_SECRET",
      "TWITTER_USER_ACCESS_TOKEN",
      "TWITTER_OAUTH2_REFRESH_TOKEN",
      "TWITTER_API_KEY",
      "TWITTER_API_SECRET",
      "TWITTER_ACCESS_TOKEN_SECRET",
    ]) {
      const val = process.env[key];
      if (val) parsed[key] = val;
    }
  }

  try {
    const summary = await args.vault.importCredentialsFromMap({
      providerId,
      values: parsed,
      actorOpId,
    });
    const safeLine = JSON.stringify({
      event: "vault_env_import_completed",
      status: summary.status,
      providerId: summary.providerId,
      connectionId: summary.connectionId,
      tokenVersion: summary.tokenVersion,
      legacyOAuth1Detected: summary.legacyOAuth1Detected,
      legacyOAuth1RetireBy: summary.legacyOAuth1RetireBy,
    });
    if (args.log) {
      args.log(safeLine);
    } else {
      process.stdout.write(`${safeLine}\n`);
    }
    return summary;
  } finally {
    for (const k of Object.keys(parsed)) {
      parsed[k] = "";
      delete parsed[k];
    }
  }
}

export function parseImportVaultCliArgs(argv: string[]): {
  providerId: SocialProviderId;
  tokensFilePath?: string;
  actorOpId: string;
} {
  let providerRaw = "x";
  let tokensFilePath: string | undefined;
  let actorOpId = "op_cli_migration";
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--provider" && argv[i + 1]) {
      providerRaw = argv[i + 1]!;
      i += 1;
    } else if (arg.startsWith("--provider=")) {
      providerRaw = arg.slice("--provider=".length);
    } else if (arg === "--file" && argv[i + 1]) {
      tokensFilePath = argv[i + 1]!;
      i += 1;
    } else if (arg.startsWith("--file=")) {
      tokensFilePath = arg.slice("--file=".length);
    } else if (arg === "--actor" && argv[i + 1]) {
      actorOpId = argv[i + 1]!;
      i += 1;
    } else if (arg.startsWith("--actor=")) {
      actorOpId = arg.slice("--actor=".length);
    }
  }
  const providerId = providerRaw.trim() as SocialProviderId;
  if (!ALL_SOCIAL_PROVIDERS.includes(providerId)) {
    throw new Error(`Unsupported social provider '${providerRaw}'`);
  }
  return { providerId, tokensFilePath, actorOpId };
}

async function main() {
  const cliArgs = parseImportVaultCliArgs(process.argv.slice(2));
  await connectToDatabase();
  try {
    await importVaultSecretsFromEnv({
      vault: socialVaultService(),
      providerId: cliArgs.providerId,
      tokensFilePath: cliArgs.tokensFilePath,
      actorOpId: cliArgs.actorOpId,
    });
  } finally {
    await disconnectFromDatabase();
  }
}

const isMainModule =
  typeof process.argv[1] === "string"
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMainModule) {
  main().catch(async (error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    await disconnectFromDatabase().catch(() => {});
    process.exit(1);
  });
}
