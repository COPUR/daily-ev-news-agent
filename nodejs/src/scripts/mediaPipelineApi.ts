import express from "express";
import { loadMediaPipelineConfig } from "../config/env.js";
import { createMediaPipelineRouter } from "../routes/mediaPipeline.js";
import { createOAuthDpopAuthMiddleware, createOAuthScopeAuthorizationMiddleware } from "../security/oauthDpop.js";

// All settings (MEDIA_WORKER_URL, MEDIA_PIPELINE_HOST/PORT/WORK) come from the single loader in src/config/env.ts.
const config = loadMediaPipelineConfig();
const safeWorkerUrl = (() => {
  const u = new URL(config.workerUrl);
  u.username = "";
  u.password = "";
  return u.toString().replace(/\/+$/, "");
})();

const app = express();
app.use(express.json({ limit: "2mb" }));
app.use(createOAuthDpopAuthMiddleware());
app.use(createOAuthScopeAuthorizationMiddleware());
app.use(createMediaPipelineRouter({ workRoot: config.workRoot }));

const server = app.listen(config.apiPort, config.apiHost, () => {
  process.stdout.write(
    `media-pipeline api http://${config.apiHost}:${config.apiPort} workRoot=${config.workRoot} worker=${safeWorkerUrl}\n`,
  );
});

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    server.close(() => {
      process.exit(0);
    });
  });
}
