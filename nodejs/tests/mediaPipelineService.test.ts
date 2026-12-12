import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MediaPipelineService } from "../src/services/mediaPipeline/service.js";
import { FileMediaRunStore } from "../src/infrastructure/mediaPipeline/fileRunStore.js";
import { defaultMediaSettings } from "../src/services/mediaPipeline/defaultSettings.js";
import { MEDIA_PIPELINE_STAGES, feature } from "../src/services/mediaPipeline/types.js";
import type { MediaStageWorker } from "../src/services/mediaPipeline/workerPort.js";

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

describe("MediaPipelineService", () => {
  it("clusters settings as domain -> screen -> feature and keeps publish dry-run", () => {
    expect(feature(defaultMediaSettings, "editorial.config.tone").emotions_selected).toEqual([
      "heyecan",
      "müjde",
      "merak",
    ]);
    expect(feature(defaultMediaSettings, "media.voice.reference_cleanup").vocal_separator).toBe("htdemucs");
    expect(feature(defaultMediaSettings, "media.config.video_profile").active).toBe("shorts_9x16");
    expect(feature(defaultMediaSettings, "publishing.hitl_publish.x_publish").dry_run).toBe(true);
  });

  it("runs stages in order, stops at human approval, and never publishes", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "media-pipeline-"));
    const service = new MediaPipelineService(new FileMediaRunStore(path.join(dir, "runs")), fakeWorker());
    const run = await service.start({ trigger: "api", seed: "tesla-fsd-eu", workDir: dir });

    expect(run.kind).toBe("media_shorts");
    expect(run.publishEnabled).toBe(false);
    expect(run.status).toBe("awaiting_approval");
    expect(run.outputPath).toBe("/tmp/den_tesla_fsd_eu_shorts_v2.mp4");
    expect(run.stages.map((s) => s.name)).toEqual([...MEDIA_PIPELINE_STAGES]);

    const byName = Object.fromEntries(run.stages.map((s) => [s.name, s]));
    for (const name of ["news", "script_dialogue", "reference_cleanup", "tts_two_speaker", "audio_qa", "asset_fetch", "render_9x16"]) {
      expect(byName[name].status).toBe("success");
      expect(byName[name].durationMs).toBeGreaterThanOrEqual(0);
    }
    expect(byName.human_approval.status).toBe("blocked");
    expect(byName.publish.status).toBe("skipped");
    expect(byName.publish.output).toMatchObject({ reason: "publish_disabled" });
  });

  it("records a failed stage, skips later work, and still never calls publish", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "media-pipeline-"));
    let publishCalled = false;
    const worker = fakeWorker({
      tts_two_speaker: () => {
        throw new Error("tts failed");
      },
      publish: () => {
        publishCalled = true;
        return {};
      },
    });
    const service = new MediaPipelineService(new FileMediaRunStore(path.join(dir, "runs")), worker);
    const run = await service.start({ trigger: "dashboard", workDir: dir });
    expect(run.status).toBe("failed");
    const byName = Object.fromEntries(run.stages.map((s) => [s.name, s]));
    expect(byName.tts_two_speaker.status).toBe("failed");
    expect(byName.tts_two_speaker.error).toBe("tts failed");
    expect(byName.audio_qa.status).toBe("pending");
    expect(byName.publish.status).toBe("pending");
    expect(publishCalled).toBe(false);
    expect(await service.get(run.id)).toEqual(run);
  });

  it("deduplicates concurrent or repeated runs sharing an idempotencyKey", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "media-pipeline-idem-"));
    let workerCalls = 0;
    const worker: MediaStageWorker = {
      async run(stage) {
        workerCalls += 1;
        return stage === "render_9x16" ? { output_path: "/tmp/idem.mp4" } : { ok: true, stage };
      },
    };
    const service = new MediaPipelineService(new FileMediaRunStore(path.join(dir, "runs")), worker);
    const first = await service.start({ trigger: "api", seed: "tesla-fsd-eu", idempotencyKey: "idem-key-001", workDir: dir });
    const callsAfterFirst = workerCalls;
    const second = await service.start({ trigger: "api", seed: "tesla-fsd-eu", idempotencyKey: "idem-key-001", workDir: dir });
    expect(second.id).toBe(first.id);
    expect(workerCalls).toBe(callsAfterFirst);
  });
});
