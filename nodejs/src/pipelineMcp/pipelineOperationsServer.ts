process.env.DOTENV_CONFIG_QUIET = "true";

async function main(): Promise<void> {
  const { runPipelineOperationsMcpServer } = await import("./pipelineOperationsRuntime.js");
  await runPipelineOperationsMcpServer();
}

main().catch((error: unknown) => {
  const name = error instanceof Error ? error.name : "Error";
  process.stderr.write(`[daily-ev-pipeline-operations-mcp] startup failed (${name}).\n`);
  process.exit(1);
});
