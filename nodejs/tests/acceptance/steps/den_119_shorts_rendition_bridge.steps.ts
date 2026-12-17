import assert from "node:assert/strict";
import { Given, Then, When } from "@cucumber/cucumber";
import type { MediaPipelineRun } from "../../../src/services/mediaPipeline/types.js";
import { buildShortPackageFromMediaRun } from "../../../src/services/shortsPublishing/index.js";
import type { ShortPackageInput } from "../../../src/services/shortsPublishing/types.js";
import type { DenAcceptanceWorld } from "../support/world.js";

type Den119State = {
  run: MediaPipelineRun | null;
  shortPkg: ShortPackageInput | null;
};

const states = new WeakMap<DenAcceptanceWorld, Den119State>();

function getState(world: DenAcceptanceWorld): Den119State {
  const existing = states.get(world);
  if (existing) return existing;
  const created: Den119State = { run: null, shortPkg: null };
  states.set(world, created);
  return created;
}

Given("a MediaPipelineRun with RenditionSpec profile shorts_9x16, audio_qa timeline_fit duration, and dialogue turns", function () {
  const state = getState(this as DenAcceptanceWorld);
  state.run = {
    id: "mpr_den119_bdd",
    trigger: "api",
    seed: "ev-charging-eu",
    status: "awaiting_human_approval",
    publishEnabled: false,
    createdAt: "2026-12-15T02:20:00Z",
    updatedAt: "2026-12-15T02:21:00Z",
    outputPath: "renders/den119-bdd.mp4",
    stages: [
      {
        name: "script_dialogue",
        status: "succeeded",
        output: {
          turns: [
            { role: "questioner", text: "Batarya geri dönüşümü ne kadar hızlandı?", durationS: 4 },
            { role: "anchor", text: "Avrupa tesislerinde kapasite iki katına çıktı.", durationS: 8 },
          ],
        },
      },
      {
        name: "audio_qa",
        status: "succeeded",
        output: {
          timeline_fit: {
            totalDurationS: 44.2,
          },
        },
      },
      {
        name: "render_9x16",
        status: "succeeded",
        output: {
          output_path: "renders/den119-bdd.mp4",
          renditions: [
            { profile: "landscape_16x9", width: 1920, height: 1080, fps: 30 },
            { profile: "shorts_9x16", width: 1080, height: 1920, fps: 30, hardCapS: 180 },
          ],
        },
      },
    ],
  } as unknown as MediaPipelineRun;
});

When("buildShortPackageFromMediaRun converts the run", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.run, "expected run");
  state.shortPkg = buildShortPackageFromMediaRun(state.run, {
    articleId: "art_den119_bdd",
    sourceUrl: "https://example.org/ev-den119-bdd",
    hook: "Batarya geri dönüşümü hızlandı",
    hashtags: ["#ElektrikliAraç", "#Batarya"],
  });
});

Then("it uses profile dimensions, timeline_fit.totalDurationS, and structured turn captions", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.shortPkg, "expected converted short package");
  assert.equal(state.shortPkg.width, 1080);
  assert.equal(state.shortPkg.height, 1920);
  assert.equal(state.shortPkg.durationSeconds, 44.2);
  assert.deepEqual(state.shortPkg.captions, [
    { startS: 0, endS: 4, text: "Batarya geri dönüşümü ne kadar hızlandı?" },
    { startS: 4, endS: 12, text: "Avrupa tesislerinde kapasite iki katına çıktı." },
  ]);
});
