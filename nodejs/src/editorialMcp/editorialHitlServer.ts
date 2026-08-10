process.env.DOTENV_CONFIG_QUIET = "true";

async function main(): Promise<void> {
  const { runEditorialHitlMcpServer } = await import("./editorialHitlRuntime.js");
  await runEditorialHitlMcpServer();
}

main().catch((error: unknown) => {
  const name = error instanceof Error ? error.name : "Error";
  process.stderr.write(`[daily-ev-editorial-hitl-mcp] startup failed (${name}).\n`);
  process.exit(1);
});
