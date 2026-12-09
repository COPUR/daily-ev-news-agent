import express from "express";
import path from "node:path";
import { createMediaPipelineRouter } from "../routes/mediaPipeline.js";

const host = process.env.MEDIA_PIPELINE_HOST || "127.0.0.1"; // 12f-allow: dev-only loopback bind default, override with MEDIA_PIPELINE_HOST
const port = Number(process.env.MEDIA_PIPELINE_PORT || 8010);
const workRoot = process.env.MEDIA_PIPELINE_WORK || path.resolve(process.cwd(), ".runtime/media-pipeline");
const app = express();
app.use(express.json({ limit: "2mb" }));
app.use(createMediaPipelineRouter({ workRoot }));
app.listen(port, host, () => {
  process.stdout.write(`media-pipeline api http://${host}:${port} workRoot=${workRoot}\n`);
});
