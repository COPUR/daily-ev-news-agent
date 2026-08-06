import { connectToDatabase, disconnectFromDatabase, pingDatabase } from "../infrastructure/mongodb/connection.js";
import { eventOutboxRepository } from "../services/eventing/outbox.js";

async function main(): Promise<void> {
  await connectToDatabase();
  const [database, outbox] = await Promise.all([
    pingDatabase(),
    eventOutboxRepository.getStats(),
  ]);
  process.stdout.write(`${JSON.stringify({ database, outbox }, null, 2)}\n`);
}

main()
  .catch((error) => {
    process.stderr.write(`eventing:mongo:status failed: ${error instanceof Error ? error.stack || error.message : String(error)}\n`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await disconnectFromDatabase();
  });
