import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MediaPipelineService } from "../src/services/mediaPipeline/service.ts";
import { FileMediaRunStore } from "../src/infrastructure/mediaPipeline/fileRunStore.ts";
import { defaultMediaSettings } from "../src/services/mediaPipeline/defaultSettings.ts";
import { MEDIA_PIPELINE_STAGES, feature } from "../src/services/mediaPipeline/types.ts";
import type { MediaStageWorker } from "../src/services/mediaPipeline/workerPort.ts";

function fakeWorker(overrides: Partial<Record<string, () => Record<string, unknown>>> = {}): MediaStageWorker {
  return {
    async run(stage) {
      if (overrides[stage]) return overrides[stage]!();
      if (stage === "render_9x16") return { output_path: "/tmp/den_tesla_fsd_eu_shorts_v2.mp4" };
      if (stage === "publish") throw new Error("publish worker must not be called when disabled");
      return { ok: true, stage };
    },
  };
}

test("settings are domain/screen/feature and publish stays dry-run", () => {
  assert.deepEqual(feature(defaultMediaSettings, "editorial.config.tone").emotions_selected, ["heyecan", "müjde", "merak"]);
  assert.equal(feature(defaultMediaSettings, "media.voice.reference_cleanup").vocal_separator, "htdemucs");
  assert.equal(feature(defaultMediaSettings, "media.config.video_profile").active, "shorts_9x16");
  assert.equal(feature(defaultMediaSettings, "publishing.hitl_publish.x_publish").dry_run, true);
});

test("runs stages in order, stops at human approval, never publishes", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "media-pipeline-"));
  const service = new MediaPipelineService(new FileMediaRunStore(path.join(dir, "runs")), fakeWorker());
  const run = await service.start({ trigger: "api", seed: "tesla-fsd-eu", workDir: dir });
  assert.equal(run.kind, "media_shorts");
  assert.equal(run.publishEnabled, false);
  assert.equal(run.status, "awaiting_approval");
  assert.equal(run.outputPath, "/tmp/den_tesla_fsd_eu_shorts_v2.mp4");
  assert.deepEqual(run.stages.map((s) => s.name), [...MEDIA_PIPELINE_STAGES]);
  const byName = Object.fromEntries(run.stages.map((s) => [s.name, s]));
  for (const name of ["news", "script_dialogue", "reference_cleanup", "tts_two_speaker", "audio_qa", "asset_fetch", "render_9x16"]) {
    assert.equal(byName[name].status, "success");
  }
  assert.equal(byName.human_approval.status, "blocked");
  assert.equal(byName.publish.status, "skipped");
});

test("failed stage skips later work and never calls publish", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "media-pipeline-"));
  let publishCalled = false;
  const worker = fakeWorker({
    tts_two_speaker: () => { throw new Error("tts failed"); },
    publish: () => { publishCalled = true; return {}; },
  });
  const service = new MediaPipelineService(new FileMediaRunStore(path.join(dir, "runs")), worker);
  const run = await service.start({ trigger: "dashboard", workDir: dir });
  assert.equal(run.status, "failed");
  const byName = Object.fromEntries(run.stages.map((s) => [s.name, s]));
  assert.equal(byName.tts_two_speaker.status, "failed");
  assert.equal(byName.audio_qa.status, "pending");
  assert.equal(byName.publish.status, "pending");
  assert.equal(publishCalled, false);
});
