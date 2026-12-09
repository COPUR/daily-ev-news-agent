import express from "express";
import { loadMediaPipelineConfig } from "../config/env.js";
import { createMediaPipelineRouter } from "../routes/mediaPipeline.js";

// All settings (MEDIA_WORKER_URL, MEDIA_PIPELINE_HOST/PORT/WORK) come from the single loader in src/config/env.ts.
const config = loadMediaPipelineConfig();
const app = express();
app.use(express.json({ limit: "2mb" }));
app.use(createMediaPipelineRouter({ workRoot: config.workRoot }));
app.listen(config.apiPort, config.apiHost, () => {
  process.stdout.write(`media-pipeline api http://${config.apiHost}:${config.apiPort} workRoot=${config.workRoot} worker=${config.workerUrl}\n`);
});
