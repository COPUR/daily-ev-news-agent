import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { After, Given, Then, When } from "@cucumber/cucumber";
import { FileMediaRunStore } from "../../../src/infrastructure/mediaPipeline/fileRunStore.js";
import {
  MediaPipelineService,
  resolveMediaPipelineSettingsFromEnv,
  resolveSentenceEdgeClips,
  type MediaPipelineRun,
  type MediaStageWorker,
} from "../../../src/services/mediaPipeline/index.js";
import type { DenAcceptanceWorld } from "../support/world.js";

type Den104State = {
  tempDir: string | null;
  rawSentence: Record<string, unknown> | null;
  clipResult: {
    cleanSentences: Array<Record<string, unknown>>;
    clipEvents: Array<Record<string, unknown>>;
    totalResyntheses: number;
  } | null;
  run: MediaPipelineRun | null;
};

const states = new WeakMap<DenAcceptanceWorld, Den104State>();

function getState(world: DenAcceptanceWorld): Den104State {
  const existing = states.get(world);
  if (existing) return existing;
  const created: Den104State = {
    tempDir: null,
    rawSentence: null,
    clipResult: null,
    run: null,
  };
  states.set(world, created);
  return created;
}

After({ tags: "@DEN-104" }, function () {
  const s = states.get(this as DenAcceptanceWorld);
  if (!s) return;
  if (s.tempDir) fs.rmSync(s.tempDir, { recursive: true, force: true });
  states.delete(this as DenAcceptanceWorld);
});

Given("a raw sentence whose first 25 ms is within 24 dB of its peak", function () {
  const state = getState(this as DenAcceptanceWorld);
  state.rawSentence = {
    sentence_id: "bdd-s1",
    text: "Avrupa pazarında elektrikli araç payı arttı.",
    seed: 100,
    onset_25ms_rel_db: -18.0,
    offset_25ms_rel_db: -34.0,
    retries: [
      { seed: 101, onset_25ms_rel_db: -20.5, offset_25ms_rel_db: -34.0 },
      { seed: 102, onset_25ms_rel_db: -31.2, offset_25ms_rel_db: -35.0 },
    ],
  };
});

When("audio QA runs", async function () {
  const state = getState(this as DenAcceptanceWorld);
  state.clipResult = await resolveSentenceEdgeClips([state.rawSentence!], {
    edgeClipRelDb: -24,
    maxResynthRetries: 2,
  });
});

Then("the sentence is re-synthesized with the next seed \\(max 2 retries\\) and the event is logged", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.clipResult);
  assert.equal(state.clipResult.totalResyntheses, 2);
  assert.equal(state.clipResult.cleanSentences[0].seed, 102);
  assert.equal(state.clipResult.clipEvents.length, 2);
  assert.equal(state.clipResult.clipEvents[1].resolved, true);
});

When("the final mix is produced", async function () {
  const state = getState(this as DenAcceptanceWorld);
  state.tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "den-104-bdd-"));
  const scripted = "Elektrikli araç şarj altyapısı hızla genişliyor.";
  const worker: MediaStageWorker = {
    async run(stage) {
      if (stage === "script_dialogue") return { script_text: scripted };
      if (stage === "audio_qa") {
        return {
          dialogue_timeline: {
            clip_check: {
              sentences: [{ sentence_id: "s1", onset_60ms_rel_db: -33.0, offset_60ms_rel_db: -34.5 }],
            },
          },
          loudness: { integrated_lufs: -14.1, true_peak_dbtp: -1.6 },
          stt_transcript: scripted,
        };
      }
      if (stage === "render_9x16") {
        return {
          output_path: "/tmp/den-104-bdd.mp4",
          final_mp4_audio_qa: {
            placed_sentences: [{ sentence_id: "s1", onset_60ms_rel_db: -33.0, offset_60ms_rel_db: -34.5 }],
            loudness: { integrated_lufs: -14.1, true_peak_dbtp: -1.6 },
            stt_transcript: scripted,
          },
        };
      }
      return { ok: true };
    },
  };
  const service = new MediaPipelineService(new FileMediaRunStore(path.join(state.tempDir, "runs")), worker);
  state.run = await service.start({
    trigger: "api",
    seed: "den-104-final-bdd",
    workDir: state.tempDir,
    settings: resolveMediaPipelineSettingsFromEnv({}),
  });
});

Then("every placed sentence starts and ends at least 30 dB below its peak", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.equal(state.run?.status, "awaiting_approval");
  const report = state.run?.stages.find((s) => s.name === "audio_qa")?.output?.audio_qa_report as {
    clip_check: Array<{ onset_60ms_rel_db: number; offset_60ms_rel_db: number; passed: boolean }>;
  };
  assert.ok(report.clip_check.length > 0);
  for (const s of report.clip_check) {
    assert.equal(s.passed, true);
    assert.ok(s.onset_60ms_rel_db <= -30);
    assert.ok(s.offset_60ms_rel_db <= -30);
  }
});

Then("integrated loudness is -14 ± 1 LUFS and true peak is at most -1.5 dBTP on the final mp4", function () {
  const state = getState(this as DenAcceptanceWorld);
  const finalQa = state.run?.stages.find((s) => s.name === "render_9x16")?.output?.final_mp4_audio_qa as {
    loudness: { integrated_lufs: number; true_peak_dbtp: number };
  };
  assert.ok(finalQa.loudness.integrated_lufs >= -15 && finalQa.loudness.integrated_lufs <= -13);
  assert.ok(finalQa.loudness.true_peak_dbtp <= -1.5);
});

Then("speech-to-text finds every scripted word", function () {
  const state = getState(this as DenAcceptanceWorld);
  const report = state.run?.stages.find((s) => s.name === "audio_qa")?.output?.audio_qa_report as {
    stt_missing_words: string[];
    passed: boolean;
  };
  assert.equal(report.passed, true);
  assert.deepEqual(report.stt_missing_words, []);
});
