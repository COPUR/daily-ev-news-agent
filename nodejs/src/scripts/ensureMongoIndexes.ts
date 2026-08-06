import { connectToDatabase, disconnectFromDatabase, ensureMongoIndexes } from "../infrastructure/mongodb/connection.js";
import { authoritativeMongoModels } from "../infrastructure/mongodb/models.js";

async function main() {
  await connectToDatabase();
  await ensureMongoIndexes();
  process.stdout.write(`${JSON.stringify({ ok: true, database: "mongodb", indexedCollections: authoritativeMongoModels.map((model) => model.collection.name).sort() }, null, 2)}\n`);
  await disconnectFromDatabase();
}

main().catch(async (error) => {
  process.stderr.write(`mongo:indexes failed: ${error instanceof Error ? error.message : String(error)}\n`);
  await disconnectFromDatabase().catch(() => undefined);
  process.exitCode = 1;
});
