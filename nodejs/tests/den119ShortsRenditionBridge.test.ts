import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { ChannelModeService } from "../src/services/channels/service.js";
import type {
  ChannelConfigRecord,
  ChannelModeAuditRecord,
  ChannelModeRepositoryPort,
  ChannelPlatform,
} from "../src/services/channels/ports.js";
import type { MediaPipelineRun } from "../src/services/mediaPipeline/types.js";
import {
  InMemoryShortsIdempotencyStore,
  InMemoryShortsOutbox,
  ShortsPublishingService,
  buildShortPackageFromMediaRun,
  createDefaultShortsAdapters,
  shortsApprovalConfirmationPhrase,
} from "../src/services/shortsPublishing/index.js";
import { createMediaPipelineRouter } from "../src/routes/mediaPipeline.js";

function dryRunChannelService(): ChannelModeService {
  const store = new Map<ChannelPlatform, ChannelConfigRecord>();
  const repo: ChannelModeRepositoryPort = {
    async listConfigs() {
      return [...store.values()];
    },
    async getConfig(platform) {
      return store.get(platform) ?? null;
    },
    async switchModeWithAudit(args) {
      const next: ChannelConfigRecord = {
        platform: args.platform,
        mode: args.toMode,
        version: (args.expectedVersion ?? 0) + 1,
        updatedBy: args.actor,
        updatedAt: args.now.toISOString(),
      };
      store.set(args.platform, next);
      const audit: ChannelModeAuditRecord = {
        auditId: `audit_${args.platform}_${next.version}`,
        channel: args.platform,
        fromMode: args.fromMode,
        toMode: args.toMode,
        actor: args.actor,
        role: args.role,
        reason: args.reason,
        occurredAt: args.now.toISOString(),
      };
      return { channel: next, audit };
    },
  };
  return new ChannelModeService(repo, {
    liveEnabled: () => false,
    defaultXMode: () => "dry-run",
  });
}

function makeAlignedRun(): MediaPipelineRun {
  return {
    id: "mpr_den119_001",
    trigger: "api",
    seed: "ev-charging-eu",
    status: "awaiting_human_approval",
    publishEnabled: false,
    createdAt: "2026-12-15T02:20:00Z",
    updatedAt: "2026-12-15T02:21:00Z",
    outputPath: "renders/den119-001.mp4",
    stages: [
      {
        name: "script_dialogue",
        status: "succeeded",
        output: {
          turns: [
            { role: "questioner", text: "Avrupa hızlı şarj tarifeleri neden değişiyor?", durationS: 4.5 },
            { role: "anchor", text: "Yeni şeffaf kilovatsaat dönemi 2027'de başlıyor.", durationS: 7.5 },
          ],
        },
      },
      {
        name: "audio_qa",
        status: "succeeded",
        output: {
          timeline_fit: {
            totalDurationS: 41.5,
          },
        },
      },
      {
        name: "render_9x16",
        status: "succeeded",
        output: {
          output_path: "renders/den119-001.mp4",
          renditions: [
            { profile: "landscape_16x9", width: 1920, height: 1080, fps: 30 },
            { profile: "shorts_9x16", width: 1080, height: 1920, fps: 30, hardCapS: 180 },
          ],
        },
      },
    ],
  } as unknown as MediaPipelineRun;
}

describe("DEN-119 Shorts run bridge alignment and POST /media-pipeline/shorts/publish", () => {
  it("selects RenditionSpec profile shorts_9x16, audio_qa timeline_fit.totalDurationS, and dialogue turns", () => {
    const pkg = buildShortPackageFromMediaRun(makeAlignedRun(), {
      articleId: "art_den119_001",
      sourceUrl: "https://example.org/ev-den119",
      hook: "Avrupa hızlı şarj tarifeleri değişiyor",
      hashtags: ["#ElektrikliAraç", "#HızlıŞarj"],
    });

    expect(pkg.width).toBe(1080);
    expect(pkg.height).toBe(1920);
    expect(pkg.durationSeconds).toBe(41.5);
    expect(pkg.captions).toEqual([
      { startS: 0, endS: 4.5, text: "Avrupa hızlı şarj tarifeleri neden değişiyor?" },
      { startS: 4.5, endS: 12, text: "Yeni şeffaf kilovatsaat dönemi 2027'de başlıyor." },
    ]);
  });

  it("wires POST /media-pipeline/shorts/publish behind operator authorization with dry-run default", async () => {
    const outbox = new InMemoryShortsOutbox();
    const shortsService = new ShortsPublishingService(createDefaultShortsAdapters(), {
      channelModes: dryRunChannelService(),
      idempotency: new InMemoryShortsIdempotencyStore(),
      outbox,
    });

    const app = express();
    app.use(express.json());
    app.use(
      createMediaPipelineRouter({
        shortsService,
        authorizeOperator: async () => ({ actorId: "ali", role: "owner" }),
      } as never),
    );

    const short = buildShortPackageFromMediaRun(makeAlignedRun(), {
      articleId: "art_den119_001",
      sourceUrl: "https://example.org/ev-den119",
      hook: "Avrupa hızlı şarj tarifeleri değişiyor",
      hashtags: ["#ElektrikliAraç", "#HızlıŞarj"],
    });

    const unapprovedRes = await request(app)
      .post("/media-pipeline/shorts/publish")
      .send({
        idempotencyKey: "den119-route-unapproved",
        short,
        approval: {
          status: "pending_approval",
          approvedBy: null,
          approvedAt: null,
          confirmationPhrase: null,
        },
      });
    expect(unapprovedRes.status).toBe(403);

    const okRes = await request(app)
      .post("/media-pipeline/shorts/publish")
      .send({
        idempotencyKey: "den119-route-001",
        short,
        platforms: ["youtube_shorts", "x"],
        requestedMode: "dry-run",
        approval: {
          status: "approved",
          approvedBy: "ali",
          approvedAt: "2026-12-15T02:22:00Z",
          confirmationPhrase: shortsApprovalConfirmationPhrase(short.shortId),
        },
      });

    expect(okRes.status).toBe(200);
    expect(okRes.body.data.dryRun).toBe(true);
    expect(okRes.body.data.results).toHaveLength(2);
    expect(outbox.list()).toHaveLength(1);
    expect(outbox.list()[0]?.topic).toBe("den.shorts.dispatched.v1");
  });
});
