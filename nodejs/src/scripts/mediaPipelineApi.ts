import express from "express";
import path from "node:path";
import { createMediaPipelineRouter } from "../routes/mediaPipeline.js";

const host = "127.0.0.1";
const port = Number(process.env.MEDIA_PIPELINE_PORT || 8010);
const workRoot = process.env.MEDIA_PIPELINE_WORK || path.resolve(process.cwd(), ".runtime/media-pipeline");
const app = express();
app.use(express.json({ limit: "2mb" }));
app.use(createMediaPipelineRouter({ workRoot }));
app.listen(port, host, () => {
  process.stdout.write(`media-pipeline api http://${host}:${port} workRoot=${workRoot}\n`);
});
