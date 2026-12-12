import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FileMediaRunStore } from "../src/infrastructure/mediaPipeline/fileRunStore.js";
import { HttpMediaStageWorker } from "../src/infrastructure/mediaPipeline/httpWorker.js";
import {
  BackgroundCompositingError,
  DEFAULT_SHORTS_SAFE_ZONE,
  MediaPipelineConfigError,
  MediaPipelineService,
  assertOverlayBoxesInsideSafeZone,
  buildShortCompositingPlan,
  computeSafeZoneRect,
  resolveMediaPipelineSettingsFromEnv,
  selectThemeBackground,
  validateMediaPipelineSettings,
  type StoryCompositingSegmentInput,
} from "../src/services/mediaPipeline/index.js";
import type { StoredThematicAsset, ThematicAssetManifest } from "../src/services/thematicAssets/index.js";

function assetFixture(overrides: Partial<StoredThematicAsset> & { id: string; theme: string; mediaType: "image" | "video" }): StoredThematicAsset {
  const ext = overrides.mediaType === "video" ? "mp4" : "jpg";
  return {
    source: "wikimedia",
    title: `${overrides.theme} EV visual`,
    objectKey: `themes/${overrides.theme}/wikimedia-${overrides.id}.${ext}`,
    sha256: "b".repeat(64),
    bytes: 2048,
    contentType: overrides.mediaType === "video" ? "video/mp4" : "image/jpeg",
    licence: "CC BY-SA 4.0",
    licenceCode: "cc-by-sa",
    licenceUrl: "https://creativecommons.org/licenses/by-sa/4.0/",
    author: "EV Commons",
    sourceUrl: `https://commons.wikimedia.org/wiki/File:${overrides.id}.${ext}`,
    attribution: `EV Commons (${overrides.id})`,
    storedAtIso: "2026-12-12T10:00:00.000Z",
    ...overrides,
  };
}

function fiveThemeManifest(): ThematicAssetManifest {
  return {
    schemaVersion: 1,
    bucket: "den-thematic-assets",
    updatedAtIso: "2026-12-12T10:00:00.000Z",
    assets: [
      assetFixture({ id: "vote-img", theme: "vote", mediaType: "image", author: "Vote Photo Author" }),
      assetFixture({ id: "vote-vid", theme: "vote", mediaType: "video", author: "Vote Video Author", licence: "CC0 1.0", licenceCode: "cc0" }),
      assetFixture({ id: "title-img", theme: "title", mediaType: "image", author: "Title Photo Author" }),
      assetFixture({ id: "approval-vid", theme: "approval", mediaType: "video", author: "Approval Video Author" }),
      assetFixture({ id: "threshold-img", theme: "threshold", mediaType: "image", author: "Threshold Photo Author" }),
      assetFixture({ id: "turkiye-img", theme: "turkiye", mediaType: "image", author: "Turkiye Photo Author" }),
    ],
  };
}

function fiveThemeSegments(): StoryCompositingSegmentInput[] {
  return [
    { id: "s1", theme: "vote", startS: 0, endS: 8, caption: "Komite oylaması tamamlandı.", speaker: "Sunucu A" },
    { id: "s2", theme: "title", startS: 8, endS: 16, caption: "Yeni güvenlik başlığı yayınlandı.", speaker: "Sunucu B" },
    { id: "s3", theme: "approval", startS: 16, endS: 24, caption: "Tip onay adımı devrede.", speaker: "Sunucu A" },
    { id: "s4", theme: "threshold", startS: 24, endS: 32, caption: "Eşik oranı yüzde seksen.", speaker: "Sunucu B" },
    { id: "s5", theme: "turkiye", startS: 32, endS: 40, caption: "Türkiye için yerel onay bekleniyor.", speaker: "Sunucu A" },
  ];
}

describe("DEN-106 background video/photo compositing and 9:16 safe-zone contracts", () => {
  it("resolves Twelve-Factor background defaults (prefer video, darken 0.55, safe zone L120 R192 T240 B470, renditions)", () => {
    const cfg = resolveMediaPipelineSettingsFromEnv({});
    expect(cfg.domains.media.screens.config.features.background).toEqual({
      enabled: true,
      prefer: "video",
      darken: 0.55,
      ken_burns: {
        zoom_start: 1.0,
        zoom_end: 1.12,
        pan: "center",
      },
      safe_zone: {
        left: 120,
        right: 192,
        top: 240,
        bottom: 470,
      },
      renditions: ["shorts_9x16", "x_portrait_720x1280"],
    });

    const overridden = resolveMediaPipelineSettingsFromEnv({
      DEN_VIDEO_MEDIA__CONFIG__BACKGROUND__PREFER: "photo",
      DEN_VIDEO_MEDIA__CONFIG__BACKGROUND__DARKEN: "0.62",
      DEN_VIDEO_MEDIA__CONFIG__BACKGROUND__SAFE_ZONE_LEFT: "140",
      DEN_VIDEO_MEDIA__CONFIG__BACKGROUND__SAFE_ZONE_BOTTOM: "480",
    });
    expect(overridden.domains.media.screens.config.features.background).toMatchObject({
      prefer: "photo",
      darken: 0.62,
      safe_zone: { left: 140, right: 192, top: 240, bottom: 480 },
    });

    expect(() =>
      resolveMediaPipelineSettingsFromEnv({ DEN_VIDEO_MEDIA__CONFIG__BACKGROUND__DARKEN: "1.2" }),
    ).toThrow(MediaPipelineConfigError);
    expect(() =>
      resolveMediaPipelineSettingsFromEnv({ DEN_VIDEO_MEDIA__CONFIG__BACKGROUND__PREFER: "audio" }),
    ).toThrow(MediaPipelineConfigError);
    expect(() =>
      resolveMediaPipelineSettingsFromEnv({
        DEN_VIDEO_MEDIA__CONFIG__BACKGROUND__SAFE_ZONE_LEFT: "700",
        DEN_VIDEO_MEDIA__CONFIG__BACKGROUND__SAFE_ZONE_RIGHT: "500",
      }),
    ).toThrow(MediaPipelineConfigError);
  });

  it("selects per-theme backgrounds preferring video and falling back to Ken Burns photo effect without cross-theme leakage", () => {
    const manifest = fiveThemeManifest();

    const voteSelected = selectThemeBackground("vote", manifest.assets, { prefer: "video" });
    expect(voteSelected.asset.theme).toBe("vote");
    expect(voteSelected.mediaType).toBe("video");
    expect(voteSelected.motionEffect).toEqual({ type: "native_video" });

    const photoPreferred = selectThemeBackground("vote", manifest.assets, { prefer: "photo" });
    expect(photoPreferred.mediaType).toBe("image");
    expect(photoPreferred.motionEffect.type).toBe("ken_burns");

    const turkiyeFallback = selectThemeBackground("turkiye", manifest.assets, {
      prefer: "video",
      kenBurns: { zoomStart: 1.0, zoomEnd: 1.15, pan: "center" },
    });
    expect(turkiyeFallback.asset.theme).toBe("turkiye");
    expect(turkiyeFallback.mediaType).toBe("image");
    expect(turkiyeFallback.motionEffect).toEqual({
      type: "ken_burns",
      zoomStart: 1.0,
      zoomEnd: 1.15,
      pan: "center",
    });

    expect(() => selectThemeBackground("charging", manifest.assets, { prefer: "video" })).toThrow(
      BackgroundCompositingError,
    );
  });

  it("enforces L120 R192 T240 B470 safe-zone bounding boxes and fails render when any caption, headline, or credit overflows", () => {
    const rect = computeSafeZoneRect(1080, 1920, DEFAULT_SHORTS_SAFE_ZONE);
    expect(rect).toEqual({
      minX: 120,
      maxX: 888,
      minY: 240,
      maxY: 1450,
      width: 768,
      height: 1210,
    });

    expect(() =>
      assertOverlayBoxesInsideSafeZone(
        [
          { kind: "headline", text: "Test", box: { x: 120, y: 240, width: 768, height: 120 } },
          { kind: "caption", text: "Alt yazı", box: { x: 140, y: 1200, width: 700, height: 140 } },
          { kind: "credit", text: "Görsel: EV Commons", box: { x: 140, y: 1380, width: 700, height: 60 } },
        ],
        rect,
      ),
    ).not.toThrow();

    expect(() =>
      assertOverlayBoxesInsideSafeZone(
        [{ kind: "caption", text: "Left violation", box: { x: 119, y: 500, width: 400, height: 80 } }],
        rect,
      ),
    ).toThrow(/safe.?zone/i);

    expect(() =>
      assertOverlayBoxesInsideSafeZone(
        [{ kind: "headline", text: "Right violation", box: { x: 400, y: 260, width: 489, height: 80 } }],
        rect,
      ),
    ).toThrow(/safe.?zone/i);

    expect(() =>
      assertOverlayBoxesInsideSafeZone(
        [{ kind: "credit", text: "Top violation", box: { x: 200, y: 239, width: 300, height: 40 } }],
        rect,
      ),
    ).toThrow(/safe.?zone/i);

    expect(() =>
      assertOverlayBoxesInsideSafeZone(
        [{ kind: "caption", text: "Bottom violation", box: { x: 200, y: 1380, width: 400, height: 71 } }],
        rect,
      ),
    ).toThrow(/safe.?zone/i);
  });

  it("builds 1080x1920 (<=45s, 30fps, metadata stripped) and derived 720x1280 renditions with source-line + reply credits and rejects >45s runs", () => {
    const settings = resolveMediaPipelineSettingsFromEnv({});
    const manifest = fiveThemeManifest();
    const plan = buildShortCompositingPlan({
      settings,
      manifest,
      headline: "Avrupa FSD Düzenlemesi",
      speakerLabel: "GÜNLÜK EV HABERLERİ",
      sourceLine: "Kaynak: RDW, ETSC",
      segments: fiveThemeSegments(),
    });

    expect(plan.primaryRendition).toMatchObject({
      profile: "shorts_9x16",
      width: 1080,
      height: 1920,
      fps: 30,
      hardCapS: 45,
      stripMetadata: true,
      darkenOverlay: 0.55,
    });
    expect(plan.xRendition).toMatchObject({
      profile: "x_portrait_720x1280",
      width: 720,
      height: 1280,
      fps: 30,
      hardCapS: 45,
      stripMetadata: true,
      safeZone: { minX: 80, maxX: 592, minY: 160, maxY: 967, width: 512, height: 807 },
    });
    expect(plan.totalDurationS).toBe(40);
    expect(plan.segments.map((s) => s.background.asset.theme)).toEqual([
      "vote",
      "title",
      "approval",
      "threshold",
      "turkiye",
    ]);
    expect(plan.creditsText).toContain("[vote] EV Commons (vote-vid)");
    expect(plan.sourceLineWithCredits).toContain("Kaynak: RDW, ETSC");
    expect(plan.sourceLineWithCredits).toContain("Görseller:");
    expect(plan.publishReplyCredits).toContain("Kaynakça & Görsel Lisansları:");
    expect(plan.publishReplyCredits).toContain("https://commons.wikimedia.org/wiki/File:turkiye-img.jpg");

    expect(() =>
      buildShortCompositingPlan({
        settings,
        manifest,
        headline: "Çok Uzun Video",
        speakerLabel: "GÜNLÜK EV HABERLERİ",
        sourceLine: "Kaynak: RDW",
        segments: [
          ...fiveThemeSegments().slice(0, 4),
          { id: "s5", theme: "turkiye", startS: 32, endS: 48, caption: "45s sınırını aşıyor." },
        ],
      }),
    ).toThrow(/hard_cap_s/i);
  });

  it("integrates compositing plan validation into MediaPipelineService render_9x16 stage and keeps publish disabled", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "den-106-service-"));
    try {
      const manifest = fiveThemeManifest();
      const service = new MediaPipelineService(new FileMediaRunStore(path.join(dir, "runs")), {
        async run(stage, ctx) {
          if (stage === "asset_fetch") return { manifest };
          if (stage === "render_9x16") {
            return {
              output_path: path.join(ctx.workDir, "shorts_1080x1920.mp4"),
              x_output_path: path.join(ctx.workDir, "x_720x1280.mp4"),
              renditions: [ctx.compositingPlan?.primaryRendition, ctx.compositingPlan?.xRendition],
              credits_text: ctx.compositingPlan?.creditsText,
              publish_reply_credits: ctx.compositingPlan?.publishReplyCredits,
            };
          }
          if (stage === "publish") throw new Error("publish must stay disabled");
          return { ok: true, stage };
        },
      });

      const okRun = await service.start({
        trigger: "api",
        seed: "den-106-ok",
        workDir: dir,
        compositing: {
          headline: "Başlık",
          speakerLabel: "Sunucu",
          sourceLine: "Kaynak: RDW",
          segments: fiveThemeSegments(),
        },
      });
      expect(okRun.status).toBe("awaiting_approval");
      expect(okRun.publishEnabled).toBe(false);
      const renderStage = okRun.stages.find((s) => s.name === "render_9x16");
      expect(renderStage?.status).toBe("success");
      expect(renderStage?.output?.credits_text).toContain("EV Commons");

      const failingRun = await service.start({
        trigger: "api",
        seed: "den-106-fail-safezone",
        workDir: dir,
        compositing: {
          headline: "Başlık",
          speakerLabel: "Sunucu",
          sourceLine: "Kaynak: RDW",
          segments: fiveThemeSegments(),
          customOverlays: [
            { kind: "caption", text: "Out of bounds", box: { x: 10, y: 10, width: 500, height: 100 } },
          ],
        },
      });
      expect(failingRun.status).toBe("failed");
      const failedRender = failingRun.stages.find((s) => s.name === "render_9x16");
      expect(failedRender?.status).toBe("failed");
      expect(failedRender?.error).toMatch(/safe.?zone/i);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("validates edge cases for Ken Burns bounds, invalid segments, missing manifest, and HTTP worker payload forwarding", async () => {
    expect(() =>
      computeSafeZoneRect(0, 1920, DEFAULT_SHORTS_SAFE_ZONE),
    ).toThrow(BackgroundCompositingError);
    expect(() =>
      computeSafeZoneRect(1080, 1920, { left: 600, right: 600, top: 240, bottom: 470 }),
    ).toThrow(/no drawable region/i);

    const rect = computeSafeZoneRect(1080, 1920, DEFAULT_SHORTS_SAFE_ZONE);
    expect(() =>
      assertOverlayBoxesInsideSafeZone(
        [{ kind: "credit", text: "zero width", box: { x: 200, y: 300, width: 0, height: 40 } }],
        rect,
      ),
    ).toThrow(/invalid bounding box/i);

    const settings = resolveMediaPipelineSettingsFromEnv({});
    const manifest = fiveThemeManifest();
    expect(() =>
      buildShortCompositingPlan({
        settings,
        manifest,
        headline: "Başlık",
        speakerLabel: "Sunucu",
        sourceLine: "Kaynak: RDW",
        segments: [],
      }),
    ).toThrow(/At least one story segment/);

    expect(() =>
      buildShortCompositingPlan({
        settings,
        manifest,
        headline: "Başlık",
        speakerLabel: "Sunucu",
        sourceLine: "Kaynak: RDW",
        segments: [
          { id: "s1", theme: "vote", startS: 0, endS: 10, caption: "A" },
          { id: "s2", theme: "title", startS: 8, endS: 16, caption: "Overlap" },
        ],
      }),
    ).toThrow(/invalid timing/);

    expect(() =>
      selectThemeBackground("", manifest.assets),
    ).toThrow(/non-empty/);

    const badBgBool = resolveMediaPipelineSettingsFromEnv({});
    (badBgBool.domains.media.screens.config.features.background as Record<string, unknown>).enabled = "yes";
    expect(() => validateMediaPipelineSettings(badBgBool)).toThrow(MediaPipelineConfigError);

    const badBgPrefer = resolveMediaPipelineSettingsFromEnv({});
    (badBgPrefer.domains.media.screens.config.features.background as Record<string, unknown>).prefer = "gif";
    expect(() => validateMediaPipelineSettings(badBgPrefer)).toThrow(MediaPipelineConfigError);

    const badKbOrder = resolveMediaPipelineSettingsFromEnv({});
    ((badKbOrder.domains.media.screens.config.features.background as Record<string, unknown>).ken_burns as Record<string, unknown>).zoom_start = 1.3;
    expect(() => validateMediaPipelineSettings(badKbOrder)).toThrow(/zoom_start/);

    const badSzDims = resolveMediaPipelineSettingsFromEnv({});
    ((badSzDims.domains.media.screens.config.features.background as Record<string, unknown>).safe_zone as Record<string, unknown>).left = 600;
    ((badSzDims.domains.media.screens.config.features.background as Record<string, unknown>).safe_zone as Record<string, unknown>).right = 500;
    expect(() => validateMediaPipelineSettings(badSzDims)).toThrow(/exceed video_profile dimensions/);

    const plan = buildShortCompositingPlan({
      settings,
      manifest,
      headline: "Başlık",
      speakerLabel: "Sunucu",
      sourceLine: "Kaynak: RDW",
      segments: fiveThemeSegments(),
    });
    let sentBody: Record<string, unknown> = {};
    const worker = new HttpMediaStageWorker({
      baseUrl: "http://worker.internal:8010",
      fetchImpl: (async (_url, init) => {
        sentBody = JSON.parse(String(init?.body || "{}"));
        return new Response(JSON.stringify({ output: { output_path: "/tmp/out.mp4" } }), { status: 200 });
      }) as typeof fetch,
    });
    await worker.run("render_9x16", {
      runId: "mpr_edge",
      workDir: "/tmp/w",
      settings,
      seed: "edge",
      previous: {},
      compositingPlan: plan,
    });
    expect(sentBody.compositingPlan).toBeTruthy();

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "den-106-missing-manifest-"));
    try {
      const svc = new MediaPipelineService(new FileMediaRunStore(path.join(dir, "runs")), {
        async run(stage) {
          return { ok: true, stage };
        },
      });
      const noManifestRun = await svc.start({
        trigger: "api",
        seed: "missing-manifest",
        workDir: dir,
        compositing: {
          headline: "Başlık",
          speakerLabel: "Sunucu",
          sourceLine: "Kaynak: RDW",
          segments: fiveThemeSegments(),
        },
      });
      expect(noManifestRun.status).toBe("failed");
      expect(noManifestRun.stages.find((s) => s.name === "render_9x16")?.error).toMatch(/manifest/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
