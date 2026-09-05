process.env.DOTENV_CONFIG_QUIET = "true";

import("./editorialHitlHttpRuntime.js").then(({ runEditorialHitlHttpServer }) => runEditorialHitlHttpServer()).catch((error: unknown) => {
  const name = error instanceof Error ? error.name : "Error";
  process.stderr.write(`[daily-ev-editorial-hitl-mcp] HTTP startup failed (${name}).\n`);
  process.exit(1);
});
