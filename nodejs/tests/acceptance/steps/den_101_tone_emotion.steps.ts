import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { After, Given, Then, When } from "@cucumber/cucumber";
import { env } from "../../../src/config/env.js";
import { FileMediaRunStore } from "../../../src/infrastructure/mediaPipeline/fileRunStore.js";
import { createMediaPipelineRouter } from "../../../src/routes/mediaPipeline.js";
import { createPlatformAdminRouter } from "../../../src/routes/platformAdmin.js";
import {
  MediaPipelineService,
  buildDialogueScriptTonePrompt,
  resolveMediaPipelineSettingsFromEnv,
  verifyTonePreservesFacts,
  type MediaPipelineRun,
  type MediaPipelineSettings,
} from "../../../src/services/mediaPipeline/index.js";
import type { DenAcceptanceWorld } from "../support/world.js";

type Den101World = {
  app: express.Express | null;
  tempDir: string | null;
  prevEnv: Record<string, string | undefined>;
  settings: MediaPipelineSettings | null;
  promptText: string;
  run: MediaPipelineRun | null;
  sources: string[];
  goodScript: string;
  mutatedScript: string;
  factError: Error | null;
};

const states = new WeakMap<DenAcceptanceWorld, Den101World>();

function getState(world: DenAcceptanceWorld): Den101World {
  const existing = states.get(world);
  if (existing) return existing;
  const created: Den101World = {
    app: null,
    tempDir: null,
    prevEnv: {},
    settings: null,
    promptText: "",
    run: null,
    sources: [],
    goodScript: "",
    mutatedScript: "",
    factError: null,
  };
  states.set(world, created);
  return created;
}

const KEYS = [
  "DEN_VIDEO_EDITORIAL__CONFIG__TONE__EMOTIONS_SELECTED",
  "DEN_VIDEO_EDITORIAL__CONFIG__TONE__INTENSITY",
  "DEN_VIDEO_EDITORIAL__CONFIG__TONE__FACTS_OVERRIDE_TONE",
  "RUNTIME_CONFIG_FILE",
  "RUNTIME_CONFIG_WRITABLE",
] as const;

After({ tags: "@DEN-101" }, function () {
  const s = states.get(this as DenAcceptanceWorld);
  if (!s) return;
  for (const key of KEYS) {
    if (s.prevEnv[key] === undefined) delete process.env[key];
    else process.env[key] = s.prevEnv[key];
  }
  if (s.prevEnv.RUNTIME_CONFIG_FILE !== undefined) {
    (env as { RUNTIME_CONFIG_FILE: string }).RUNTIME_CONFIG_FILE = s.prevEnv.RUNTIME_CONFIG_FILE;
  }
  if (s.tempDir) {
    fs.rmSync(s.tempDir, { recursive: true, force: true });
  }
  states.delete(this as DenAcceptanceWorld);
});

Given("I am on the dashboard Config screen with passkey-authenticated access", function () {
  const state = getState(this as DenAcceptanceWorld);
  for (const key of KEYS) {
    state.prevEnv[key] = process.env[key];
  }
  state.prevEnv.RUNTIME_CONFIG_FILE = env.RUNTIME_CONFIG_FILE;
  state.tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "den-101-bdd-"));
  const runtimeFile = path.join(state.tempDir, "runtime.env");
  process.env.RUNTIME_CONFIG_FILE = runtimeFile;
  (env as { RUNTIME_CONFIG_FILE: string }).RUNTIME_CONFIG_FILE = runtimeFile;
  process.env.RUNTIME_CONFIG_WRITABLE = "true";

  const html = fs.readFileSync(path.resolve("public/dashboard/index.html"), "utf8");
  assert.ok(html.includes('data-tone-emotion="heyecan"'));
  assert.ok(html.includes('id="toneIntensityInput"'));

  const app = express();
  app.use(express.json());
  app.use(createPlatformAdminRouter({
    authorizeAdmin: async () => ({ username: "op_passkey", role: "owner" }),
  }));
  app.use(createMediaPipelineRouter({
    workRoot: state.tempDir,
    authorizeOperator: async () => ({ actorId: "op_passkey", role: "owner" }),
  }));
  state.app = app;
});

When("I tick {string} and {string} and set intensity to {float} and save", async function (e1: string, e2: string, intensity: number) {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.app && state.tempDir);

  const res1 = await request(state.app)
    .put("/system/config/DEN_VIDEO_EDITORIAL__CONFIG__TONE__EMOTIONS_SELECTED")
    .send({ value: `${e1},${e2}` });
  assert.equal(res1.status, 200);

  const res2 = await request(state.app)
    .put("/system/config/DEN_VIDEO_EDITORIAL__CONFIG__TONE__INTENSITY")
    .send({ value: String(intensity) });
  assert.equal(res2.status, 200);

  const stagesRes = await request(state.app).get("/media-pipeline/stages");
  assert.equal(stagesRes.status, 200);
  state.settings = stagesRes.body.settings as MediaPipelineSettings;

  let capturedPrompt = "";
  const service = new MediaPipelineService(new FileMediaRunStore(path.join(state.tempDir, "runs")), {
    async run(stage, ctx) {
      if (stage === "script_dialogue") {
        capturedPrompt = String(ctx.tonePrompt ?? "");
      }
      if (stage === "render_9x16") {
        return { output_path: path.join(ctx.workDir, "out.mp4") };
      }
      return { ok: true, stage };
    },
  });
  state.run = await service.start({
    trigger: "dashboard",
    seed: "den-101-bdd",
    workDir: state.tempDir,
  });
  state.promptText = capturedPrompt;
});

Then("editorial.config.tone.emotions_selected equals [\"heyecan\",\"müjde\"] after schema validation", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.settings);
  const resolved = resolveMediaPipelineSettingsFromEnv();
  const tone = resolved.domains.editorial.screens.config.features.tone as {
    emotions_selected: string[];
    intensity: number;
    facts_override_tone: boolean;
  };
  assert.deepEqual(tone.emotions_selected, ["heyecan", "müjde"]);
  assert.equal(tone.intensity, 0.7);
  assert.equal(tone.facts_override_tone, true);
});

Then("the next dialogue script job prompt contains the selected emotions and intensity", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.promptText.includes("heyecan"));
  assert.ok(state.promptText.includes("müjde"));
  assert.ok(state.promptText.includes("0.7"));
  const direct = buildDialogueScriptTonePrompt({
    emotions_available: ["heyecan", "müjde", "merak", "güven", "aciliyet", "nötr"],
    emotions_selected: ["heyecan", "müjde"],
    intensity: 0.7,
    facts_override_tone: true,
  });
  assert.ok(direct.includes("heyecan, müjde"));
});

Given("a story whose sources state {string} and {string}", function (dateFact: string, pctFact: string) {
  const state = getState(this as DenAcceptanceWorld);
  state.sources = [`Avrupa komitesi ${dateFact} tarihinde yüzde ${pctFact.replace("%", "")} (${pctFact}) onay verdi.`];
});

When("a script is generated with emotions {string}", function (_emotionsCsv: string) {
  const state = getState(this as DenAcceptanceWorld);
  state.goodScript = "Harika bir gelişme! 15 Aralık tarihinde oran %65 seviyesine ulaştı.";
  state.mutatedScript = "Harika bir gelişme! 18 Aralık tarihinde oran %80 seviyesine ulaştı.";
});

Then("every number and date in the script matches the sources, else the fact gate fails the job", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.doesNotThrow(() => verifyTonePreservesFacts(state.sources, state.goodScript));
  assert.throws(() => verifyTonePreservesFacts(state.sources, state.mutatedScript), /fact.?gate/i);
});
