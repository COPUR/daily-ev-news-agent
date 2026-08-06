import { connectToDatabase, disconnectFromDatabase } from "../infrastructure/mongodb/connection.js";
import { runPipeline } from "../services/pipeline.js";
import { hydrateRuntimeSecretsFromDb } from "../services/runtimeAdmin.js";

async function main() {
  await connectToDatabase();
  await hydrateRuntimeSecretsFromDb();
  const outcome = await runPipeline({ forcePost: false });
  // eslint-disable-next-line no-console
  console.log(JSON.stringify(outcome, null, 2));
  await disconnectFromDatabase();
}

main().catch(async (error) => {
  // eslint-disable-next-line no-console
  console.error(error);
  await disconnectFromDatabase();
  process.exit(1);
});
