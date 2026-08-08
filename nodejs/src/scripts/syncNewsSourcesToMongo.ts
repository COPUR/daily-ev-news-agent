import { connectToDatabase, disconnectFromDatabase } from "../infrastructure/mongodb/connection.js";
import { mongoNewsSourceCatalogRepository } from "../infrastructure/mongodb/newsSourceCatalogAdapter.js";
import { NEWS_SOURCE_CATALOG, NEWS_SOURCE_CATALOG_VERSION } from "../services/newsSources/catalog.js";
import { syncNewsSourceCatalog } from "../services/newsSources/sync.js";

function boolArg(name: string, fallback: boolean) {
  const raw = process.argv.find((item) => item.startsWith(`--${name}=`))?.split("=").slice(1).join("=");
  if (raw === undefined) return fallback;
  if (["true", "1", "yes", "on"].includes(raw.toLowerCase())) return true;
  if (["false", "0", "no", "off"].includes(raw.toLowerCase())) return false;
  throw new Error(`Invalid boolean for --${name}`);
}

async function main() {
  await connectToDatabase();
  try {
    const result = await syncNewsSourceCatalog({
      catalog: NEWS_SOURCE_CATALOG,
      repository: mongoNewsSourceCatalogRepository,
      preserveEnabled: boolArg("preserve-enabled", true),
      disableDummySources: boolArg("disable-dummy", false),
    });
    process.stdout.write(`${JSON.stringify({ ok: true, catalogVersion: NEWS_SOURCE_CATALOG_VERSION, ...result })}\n`);
  } finally {
    await disconnectFromDatabase();
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
