import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { After, Given, Then, When } from "@cucumber/cucumber";
import { FileMediaRunStore } from "../../../src/infrastructure/mediaPipeline/fileRunStore.js";
import {
  MediaPipelineService,
  resolveMediaPipelineSettingsFromEnv,
  fitDialogueTimelineDuration,
  validateEditorialDialogueSettings,
  validateTwoSpeakerDialogueTurns,
  type MediaPipelineRun,
  type MediaPipelineSettings,
  type MediaStageWorker,
} from "../../../src/services/mediaPipeline/index.js";
import type { DenAcceptanceWorld } from "../support/world.js";

type Den102State = {
  tempDir: string | null;
  settings: MediaPipelineSettings | null;
  turns: Array<Record<string, unknown>>;
  run: MediaPipelineRun | null;
  timelineFit: {
    keptTurns: Array<Record<string, unknown>>;
    droppedPairIndices: number[];
    turnGapMs: number;
    atempo: number;
    totalDurationS: number;
  } | null;
};

const states = new WeakMap<DenAcceptanceWorld, Den102State>();

function getState(world: DenAcceptanceWorld): Den102State {
  const existing = states.get(world);
  if (existing) return existing;
  const created: Den102State = {
    tempDir: null,
    settings: null,
    turns: [],
    run: null,
    timelineFit: null,
  };
  states.set(world, created);
  return created;
}

After({ tags: "@DEN-102" }, function () {
  const s = states.get(this as DenAcceptanceWorld);
  if (!s) return;
  if (s.tempDir) fs.rmSync(s.tempDir, { recursive: true, force: true });
  states.delete(this as DenAcceptanceWorld);
});

Given("dialogue.enabled is true with roles anchor=female_clone and questioner=male_clone", function () {
  const state = getState(this as DenAcceptanceWorld);
  const settings = resolveMediaPipelineSettingsFromEnv({
    DEN_EDITORIAL_ANONYMITY_FORBIDDEN_TERMS: "gizli_personel",
  });
  const cfg = validateEditorialDialogueSettings(
    settings.domains.editorial.screens.story_pipeline.features.dialogue,
  );
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.roles.anchor, "female_clone");
  assert.equal(cfg.roles.questioner, "male_clone");
  state.settings = settings;
});

When("the script stage runs on a story with at least 2 sources", async function () {
  const state = getState(this as DenAcceptanceWorld);
  state.tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "den-102-bdd-"));
  const emittedTurns = [
    {
      role: "questioner",
      theme: "ev_charging",
      text: "AB hangi yeni şarj kararını aldı?",
      head: "Yeni Şarj Kuralı",
      sub: "Hızlı istasyonlar",
      optional: false,
      durationS: 3.5,
    },
    {
      role: "anchor",
      theme: "ev_charging",
      text: "Avrupa Komisyonu dün Brüksel'de her 60 km'de hızlı şarj zorunluluğunu menzil kaygısını gidermek için ihale modeliyle onayladı.",
      head: "60 km Kuralı",
      sub: "AB Komisyonu kararı",
      optional: false,
      fiveN1k: ["ne", "kim", "nerede", "ne_zaman", "neden", "nasil"],
      durationS: 15.0,
    },
  ];
  const worker: MediaStageWorker = {
    async run(stage) {
      if (stage === "script_dialogue") return { turns: emittedTurns };
      if (stage === "render_9x16") return { output_path: "/tmp/den-102-bdd.mp4" };
      return { ok: true };
    },
  };
  const service = new MediaPipelineService(new FileMediaRunStore(path.join(state.tempDir, "runs")), worker);
  const run = await service.start({
    trigger: "api",
    seed: "den-102-story",
    workDir: state.tempDir,
    settings: state.settings!,
    dialogueSources: ["https://src1.example.com", "https://src2.example.com"],
  });
  state.run = run;
  const output = run.stages.find((s) => s.name === "script_dialogue")?.output ?? {};
  state.turns = Array.isArray(output.turns) ? (output.turns as Array<Record<string, unknown>>) : [];
});

Then("turns alternate questioner -> anchor, questions are at most 8 words", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.equal(state.run?.status, "awaiting_approval");
  const validated = validateTwoSpeakerDialogueTurns(state.turns, {
    sources: ["https://src1.example.com", "https://src2.example.com"],
    maxQuestionWords: 8,
    forbiddenTerms: ["gizli_personel"],
  });
  assert.equal(validated[0].role, "questioner");
  assert.equal(validated[1].role, "anchor");
});

Then("the anchor turns cover Ne, Kim, Nerede, Ne zaman, Neden, Nasıl", function () {
  const state = getState(this as DenAcceptanceWorld);
  const covered = new Set<string>();
  for (const turn of state.turns) {
    if (turn.role === "anchor" && Array.isArray(turn.fiveN1k)) {
      for (const dim of turn.fiveN1k) covered.add(String(dim));
    }
  }
  for (const expected of ["ne", "kim", "nerede", "ne_zaman", "neden", "nasil"]) {
    assert.ok(covered.has(expected), `missing 5N1K dimension ${expected}`);
  }
});

Then("no anonymity term appears in any turn", function () {
  const state = getState(this as DenAcceptanceWorld);
  for (const turn of state.turns) {
    const joined = `${turn.text ?? ""} ${turn.head ?? ""} ${turn.sub ?? ""}`.toLocaleLowerCase("tr-TR");
    assert.ok(!joined.includes("gizli_personel"));
  }
});

Given("synthesized audio is 52 s and the hard cap is 45 s", function () {
  const state = getState(this as DenAcceptanceWorld);
  state.turns = [
    { role: "questioner", theme: "grid", text: "Yeni karar ne?", head: "Ne", sub: "Detay", optional: false, durationS: 3.5 },
    { role: "anchor", theme: "grid", text: "Ana bilgi açıklandı.", head: "Ana", sub: "Detay", optional: false, fiveN1k: ["ne", "kim", "nerede", "ne_zaman", "neden", "nasil"], durationS: 14.5 },
    { role: "questioner", theme: "policy", text: "Ne zaman başlıyor?", head: "Ne zaman", sub: "Detay", optional: false, durationS: 3.0 },
    { role: "anchor", theme: "policy", text: "2026 yılında başlıyor.", head: "2026", sub: "Takvim", optional: false, durationS: 16.0 },
    { role: "questioner", theme: "market", text: "Ek detay var mı?", head: "Ek", sub: "Opsiyonel", optional: true, durationS: 3.5 },
    { role: "anchor", theme: "market", text: "Opsiyonel piyasa yorumu.", head: "Yorum", sub: "Piyasa", optional: true, durationS: 10.5 },
  ];
});

When("the assembler fits the timeline", function () {
  const state = getState(this as DenAcceptanceWorld);
  state.timelineFit = fitDialogueTimelineDuration(state.turns, {
    hardCapS: 45,
    minGapMs: 160,
    initialGapMs: 200,
    maxAtempo: 1.03,
    dropOptionalPairsToFit: true,
  });
});

Then("optional Q\\/A pairs are dropped first and atempo never exceeds 1.03", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.timelineFit);
  assert.deepEqual(state.timelineFit.droppedPairIndices, [2]);
  assert.ok(state.timelineFit.atempo <= 1.03);
  assert.ok(state.timelineFit.totalDurationS <= 45);
  assert.ok(state.timelineFit.turnGapMs >= 160);
});
