import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { After, Given, Then, When } from "@cucumber/cucumber";
import { FileMediaRunStore } from "../../../src/infrastructure/mediaPipeline/fileRunStore.js";
import {
  MediaPipelineService,
  buildShortCompositingPlan,
  resolveMediaPipelineSettingsFromEnv,
  type MediaPipelineRun,
  type MediaPipelineSettings,
  type ShortCompositingPlan,
  type StoryCompositingSegmentInput,
} from "../../../src/services/mediaPipeline/index.js";
import type { StoredThematicAsset, ThematicAssetManifest } from "../../../src/services/thematicAssets/index.js";
import type { DenAcceptanceWorld } from "../support/world.js";

type Den106State = {
  manifest: ThematicAssetManifest | null;
  settings: MediaPipelineSettings | null;
  plan: ShortCompositingPlan | null;
  run: MediaPipelineRun | null;
  lastError: Error | null;
  tempDir: string | null;
};

const states = new WeakMap<DenAcceptanceWorld, Den106State>();

function getState(world: DenAcceptanceWorld): Den106State {
  const existing = states.get(world);
  if (existing) return existing;
  const created: Den106State = {
    manifest: null,
    settings: null,
    plan: null,
    run: null,
    lastError: null,
    tempDir: null,
  };
  states.set(world, created);
  return created;
}

After({ tags: "@DEN-106" }, function () {
  const s = states.get(this as DenAcceptanceWorld);
  if (s?.tempDir) {
    fs.rmSync(s.tempDir, { recursive: true, force: true });
  }
  states.delete(this as DenAcceptanceWorld);
});

function buildAsset(
  theme: string,
  id: string,
  mediaType: "video" | "image",
  author: string,
  licence: string,
): StoredThematicAsset {
  const ext = mediaType === "video" ? "mp4" : "jpg";
  return {
    id,
    theme,
    source: "wikimedia",
    mediaType,
    title: `${theme} background asset`,
    objectKey: `themes/${theme}/wikimedia-${id}.${ext}`,
    sha256: "a".repeat(64),
    bytes: 4096,
    contentType: mediaType === "video" ? "video/mp4" : "image/jpeg",
    licence,
    licenceCode: licence.startsWith("CC0") ? "cc0" : "cc-by-sa",
    licenceUrl: "https://creativecommons.org/licenses/by-sa/4.0/",
    author,
    sourceUrl: `https://commons.wikimedia.org/wiki/File:${id}.${ext}`,
    attribution: `${author} (${licence})`,
    storedAtIso: "2026-12-12T10:00:00.000Z",
  };
}

function buildSegments(): StoryCompositingSegmentInput[] {
  return [
    { id: "seg-1", theme: "vote", startS: 0, endS: 8, caption: "Meclis oylaması tamamlandı.", speaker: "Sunucu A" },
    { id: "seg-2", theme: "title", startS: 8, endS: 16, caption: "Yeni düzenleme başlığı açıklandı.", speaker: "Sunucu B" },
    { id: "seg-3", theme: "approval", startS: 16, endS: 24, caption: "Avrupa onay süreci başlıyor.", speaker: "Sunucu A" },
    { id: "seg-4", theme: "threshold", startS: 24, endS: 32, caption: "Kritik eşik yüzde seksen oldu.", speaker: "Sunucu B" },
    { id: "seg-5", theme: "turkiye", startS: 32, endS: 40, caption: "Türkiye takvimi bekleniyor.", speaker: "Sunucu A" },
  ];
}

Given("assets exist for themes vote, title, approval, threshold, turkiye", function () {
  const state = getState(this as DenAcceptanceWorld);
  state.settings = resolveMediaPipelineSettingsFromEnv({});
  state.manifest = {
    schemaVersion: 1,
    bucket: "den-thematic-assets",
    updatedAtIso: "2026-12-12T10:00:00.000Z",
    assets: [
      buildAsset("vote", "vote-vid", "video", "Ankara Studio", "CC BY-SA 4.0"),
      buildAsset("vote", "vote-img", "image", "Backup Photo", "CC0 1.0"),
      buildAsset("title", "title-img", "image", "EV Photo", "CC BY-SA 4.0"),
      buildAsset("approval", "approval-vid", "video", "Brussels Archive", "CC0 1.0"),
      buildAsset("threshold", "threshold-img", "image", "Grid Commons", "CC BY-SA 4.0"),
      buildAsset("turkiye", "turkiye-img", "image", "Istanbul Commons", "CC BY-SA 4.0"),
    ],
  };
});

When("the render stage builds the Short", async function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.manifest && state.settings);
  state.tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "den-106-bdd-"));
  const service = new MediaPipelineService(new FileMediaRunStore(path.join(state.tempDir, "runs")), {
    async run(stage, ctx) {
      if (stage === "asset_fetch") {
        return { manifest: state.manifest };
      }
      if (stage === "render_9x16") {
        return {
          output_path: path.join(ctx.workDir, "short_1080x1920.mp4"),
          x_output_path: path.join(ctx.workDir, "short_720x1280.mp4"),
          compositing_plan: ctx.compositingPlan,
        };
      }
      return { ok: true, stage };
    },
  });
  state.run = await service.start({
    trigger: "api",
    seed: "den-106-bdd",
    workDir: state.tempDir,
    settings: state.settings,
    compositing: {
      headline: "FSD Avrupa ve Türkiye Süreci",
      speakerLabel: "GÜNLÜK EV HABERLERİ",
      sourceLine: "Kaynak: RDW, ETSC",
      segments: buildSegments(),
    },
  });
  const renderStage = state.run.stages.find((s) => s.name === "render_9x16");
  state.plan = (renderStage?.output?.compositing_plan ?? null) as ShortCompositingPlan | null;
});

Then(
  "each theme segment uses a background from its own theme, with credits in the source line and publish reply",
  function () {
    const state = getState(this as DenAcceptanceWorld);
    assert.ok(state.run && state.plan);
    assert.equal(state.run.status, "awaiting_approval");
    assert.equal(state.run.publishEnabled, false);
    assert.equal(state.plan.segments.length, 5);
    for (const seg of state.plan.segments) {
      assert.equal(seg.background.asset.theme, seg.theme);
      assert.ok(seg.background.objectKey.startsWith(`themes/${seg.theme}/`));
    }
    assert.equal(state.plan.segments[0].background.mediaType, "video");
    assert.equal(state.plan.segments[0].background.motionEffect.type, "native_video");
    assert.equal(state.plan.segments[1].background.mediaType, "image");
    assert.equal(state.plan.segments[1].background.motionEffect.type, "ken_burns");
    assert.ok(state.plan.sourceLineWithCredits.includes("Kaynak:"));
    assert.ok(state.plan.sourceLineWithCredits.includes("Ankara Studio"));
    assert.ok(state.plan.publishReplyCredits.includes("https://commons.wikimedia.org/wiki/File:vote-vid.mp4"));
    assert.ok(state.plan.publishReplyCredits.includes("Istanbul Commons"));
  },
);

When("any caption, headline or credit is drawn outside the safe zone L120 R192 T240 B470", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.manifest && state.settings);
  state.lastError = null;
  try {
    buildShortCompositingPlan({
      settings: state.settings,
      manifest: state.manifest,
      headline: "Başlık",
      speakerLabel: "Sunucu",
      sourceLine: "Kaynak: RDW",
      segments: buildSegments(),
      customOverlays: [
        {
          kind: "caption",
          text: "Taşan altyazı",
          box: { x: 80, y: 1500, width: 900, height: 120 },
        },
      ],
    });
  } catch (err) {
    state.lastError = err as Error;
  }
});

Then("its bounding box check fails the render with a safe-zone violation", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.lastError instanceof Error);
  assert.match(state.lastError.message, /safe.?zone/i);
});

Given("default Shorts output settings from the Twelve-Factor loader", function () {
  const state = getState(this as DenAcceptanceWorld);
  state.settings = resolveMediaPipelineSettingsFromEnv({});
});

When("the compositing profile is resolved for Shorts and X", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.settings);
  state.manifest = {
    schemaVersion: 1,
    bucket: "den-thematic-assets",
    updatedAtIso: "2026-12-12T10:00:00.000Z",
    assets: [
      buildAsset("vote", "v1", "video", "A1", "CC0 1.0"),
      buildAsset("title", "t1", "image", "A2", "CC BY-SA 4.0"),
      buildAsset("approval", "a1", "video", "A3", "CC0 1.0"),
      buildAsset("threshold", "th1", "image", "A4", "CC0 1.0"),
      buildAsset("turkiye", "tr1", "image", "A5", "CC BY-SA 4.0"),
    ],
  };
  state.plan = buildShortCompositingPlan({
    settings: state.settings,
    manifest: state.manifest,
    headline: "Kısa Özet",
    speakerLabel: "Sunucu",
    sourceLine: "Kaynak: ETSC",
    segments: buildSegments(),
  });
});

Then(
  "the default output is 1080x1920, 30 fps, at most 45 s, metadata stripped, with a derived 720x1280 X rendition",
  function () {
    const state = getState(this as DenAcceptanceWorld);
    assert.ok(state.plan);
    assert.equal(state.plan.primaryRendition.profile, "shorts_9x16");
    assert.equal(state.plan.primaryRendition.width, 1080);
    assert.equal(state.plan.primaryRendition.height, 1920);
    assert.equal(state.plan.primaryRendition.fps, 30);
    assert.ok(state.plan.totalDurationS <= 45);
    assert.equal(state.plan.primaryRendition.hardCapS, 45);
    assert.equal(state.plan.primaryRendition.stripMetadata, true);
    assert.equal(state.plan.xRendition.profile, "x_portrait_720x1280");
    assert.equal(state.plan.xRendition.width, 720);
    assert.equal(state.plan.xRendition.height, 1280);
    assert.equal(state.plan.xRendition.fps, 30);
    assert.equal(state.plan.xRendition.stripMetadata, true);
  },
);
