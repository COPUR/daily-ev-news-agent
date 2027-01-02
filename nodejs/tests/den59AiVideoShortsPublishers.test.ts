import { describe, expect, it } from "vitest";
import { ChannelModeService } from "../src/services/channels/service.js";
import type { ChannelConfigRecord, ChannelModeAuditRecord, ChannelModeRepositoryPort, ChannelPlatform } from "../src/services/channels/ports.js";
import {
  InMemoryShortsIdempotencyStore,
  InMemoryShortsOutbox,
  SHORTS_PLATFORMS,
  SHORTS_PUBLISHING_ASYNCAPI_CONTRACT,
  SHORTS_PUBLISHING_OPENAPI_CONTRACT,
  ShortsPublishingService,
  buildShortPackageFromMediaRun,
  buildShortPublicationPackage,
  createDefaultShortsAdapters,
  shortsApprovalConfirmationPhrase,
} from "../src/services/shortsPublishing/index.js";
import type { MediaPipelineRun } from "../src/services/mediaPipeline/types.js";

function createInMemoryChannelRepo(initialModes: Partial<Record<ChannelPlatform, "dry-run" | "live">> = {}): ChannelModeRepositoryPort {
  const store = new Map<ChannelPlatform, ChannelConfigRecord>();
  for (const [platform, mode] of Object.entries(initialModes) as Array<[ChannelPlatform, "dry-run" | "live"]>) {
    store.set(platform, {
      platform,
      mode,
      version: 1,
      updatedBy: "owner",
      updatedAt: "2026-12-13T01:00:00Z",
    });
  }
  return {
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
}

function validShortInput() {
  return {
    shortId: "short-den59-001",
    sourceRunId: "mpr_test_001",
    articleId: "art_ev_001",
    sourceUrl: "https://example.org/ev-tariff-news",
    mediaPath: "renders/den59-001.mp4",
    aspectRatio: "9:16" as const,
    width: 1080,
    height: 1920,
    durationSeconds: 42,
    hook: "Avrupa hızlı şarj tarifeleri 2027'de değişiyor",
    captions: [
      { startS: 0, endS: 4.5, text: "Avrupa hızlı şarj tarifeleri değişiyor." },
      { startS: 4.7, endS: 12.0, text: "Yeni şeffaf fiyat dönemi başlıyor." },
    ],
    hashtags: ["#ElektrikliAraç", "#HızlıŞarj", "#EVHaber"],
  };
}

describe("DEN-59 AI video shorts packaging & 4-platform publisher ports", () => {
  it("defines contract-first OpenAPI 3.1 and AsyncAPI 3.0 schemas for 4-platform Shorts dispatch", () => {
    expect(SHORTS_PUBLISHING_OPENAPI_CONTRACT.openapi).toBe("3.1.0");
    expect(SHORTS_PUBLISHING_OPENAPI_CONTRACT.paths["/media-pipeline/shorts/publish"]).toBeDefined();
    expect(SHORTS_PUBLISHING_ASYNCAPI_CONTRACT.asyncapi).toBe("3.0.0");
    expect(SHORTS_PUBLISHING_ASYNCAPI_CONTRACT.channels["den.shorts.dispatched.v1"]).toBeDefined();
  });

  it("validates vertical 9:16 shorts package (<= 180s, hook, captions, hashtags, DLP)", () => {
    const pkg = buildShortPublicationPackage(validShortInput());
    expect(pkg.aspectRatio).toBe("9:16");
    expect(pkg.durationSeconds).toBe(42);
    expect(pkg.platformHashtags.x).toEqual(["#ElektrikliAraç", "#HızlıŞarj"]);
    expect(pkg.platformHashtags.youtube_shorts).toEqual(["#ElektrikliAraç", "#HızlıŞarj", "#EVHaber"]);

    // Rejects horizontal 16:9 video
    expect(() =>
      buildShortPublicationPackage({
        ...validShortInput(),
        width: 1280,
        height: 720,
      }),
    ).toThrow(/vertical|9:16/i);

    // Rejects duration over 180s YouTube Shorts cap
    expect(() =>
      buildShortPublicationPackage({
        ...validShortInput(),
        durationSeconds: 185,
      }),
    ).toThrow(/180|duration/i);

    // Rejects secret token leaks in hook/captions
    const fakeToken = ["sk", "shorts", "secretLeak0123456789"].join("-");
    expect(() =>
      buildShortPublicationPackage({
        ...validShortInput(),
        hook: `Secret leak ${fakeToken}`,
      }),
    ).toThrow(/secret|DLP/i);
  });

  it("fails closed without human approval and defaults to dry-run across youtube_shorts, instagram_reels, tiktok, and x", async () => {
    let adapterCalls = 0;
    const baseAdapters = createDefaultShortsAdapters();
    const countedAdapters = Object.fromEntries(
      SHORTS_PLATFORMS.map((platform) => [
        platform,
        {
          ...baseAdapters[platform],
          async publish(input: Parameters<(typeof baseAdapters)[typeof platform]["publish"]>[0]) {
            adapterCalls += 1;
            return baseAdapters[platform].publish(input);
          },
        },
      ]),
    ) as typeof baseAdapters;

    const channelModes = new ChannelModeService(createInMemoryChannelRepo(), {
      liveEnabled: () => false,
    });
    const outbox = new InMemoryShortsOutbox();
    const idempotency = new InMemoryShortsIdempotencyStore();
    const service = new ShortsPublishingService(countedAdapters, { channelModes, idempotency, outbox });

    // Unapproved publish fails closed BEFORE touching any adapter
    await expect(
      service.publish({
        idempotencyKey: "idem-000",
        short: validShortInput(),
        approval: {
          status: "pending_approval",
          approvedBy: null,
          approvedAt: null,
          confirmationPhrase: null,
        },
      }),
    ).rejects.toThrow(/approval required|human_approval_required/i);
    expect(adapterCalls).toBe(0);

    // Approved publish defaults to dry-run across all 4 platforms
    const approvedResult = await service.publish({
      idempotencyKey: "idem-001",
      short: validShortInput(),
      approval: {
        status: "approved",
        approvedBy: "owner",
        approvedAt: "2026-12-13T01:02:00Z",
        confirmationPhrase: shortsApprovalConfirmationPhrase("short-den59-001"),
      },
    });
    expect(approvedResult.dryRun).toBe(true);
    expect(approvedResult.deduplicated).toBe(false);
    expect(approvedResult.results.map((r: { platform: string }) => r.platform)).toEqual([...SHORTS_PLATFORMS]);
    expect(approvedResult.results.every((r: { dryRun: boolean; status: string }) => r.dryRun && r.status === "dry_run_recorded")).toBe(true);
    expect(adapterCalls).toBe(4);
    expect(outbox.list()).toHaveLength(1);
    expect(outbox.list()[0].headers).toMatchObject({
      ce_specversion: "1.0",
      ce_type: "den.shorts.dispatched.v1",
      ce_source: "daily-ev-news-agent/shorts-publishing",
      ce_subject: "short-den59-001",
    });

    // Requesting live when channel is dry-run fails closed
    await expect(
      service.publish({
        idempotencyKey: "idem-live-0",
        short: validShortInput(),
        requestedMode: "live",
        approval: {
          status: "approved",
          approvedBy: "owner",
          approvedAt: "2026-12-13T01:02:00Z",
          confirmationPhrase: shortsApprovalConfirmationPhrase("short-den59-001"),
        },
      }),
    ).rejects.toThrow(/dry-run|live/i);
  });

  it("deduplicates repeated idempotent publish commands without re-invoking adapters or duplicating outbox events", async () => {
    let calls = 0;
    const baseAdapters = createDefaultShortsAdapters();
    const countedAdapters = Object.fromEntries(
      SHORTS_PLATFORMS.map((p) => [
        p,
        {
          ...baseAdapters[p],
          async publish(input: Parameters<(typeof baseAdapters)[typeof p]["publish"]>[0]) {
            calls += 1;
            return baseAdapters[p].publish(input);
          },
        },
      ]),
    ) as typeof baseAdapters;

    const channelModes = new ChannelModeService(createInMemoryChannelRepo(), { liveEnabled: () => false });
    const outbox = new InMemoryShortsOutbox();
    const idempotency = new InMemoryShortsIdempotencyStore();
    const service = new ShortsPublishingService(countedAdapters, { channelModes, idempotency, outbox });

    const command = {
      idempotencyKey: "idem-replay-1",
      short: validShortInput(),
      approval: {
        status: "approved" as const,
        approvedBy: "owner",
        approvedAt: "2026-12-13T01:03:00Z",
        confirmationPhrase: shortsApprovalConfirmationPhrase("short-den59-001"),
      },
    };

    const first = await service.publish(command);
    const second = await service.publish(command);
    expect(first.deduplicated).toBe(false);
    expect(second.deduplicated).toBe(true);
    expect(calls).toBe(4);
    expect(outbox.list()).toHaveLength(1);
    expect(second.outboxEvent.eventId).toBe(first.outboxEvent.eventId);
  });

  it("routes to official live adapter only when channel mode is owner-enabled live and bridges MediaPipelineRun", async () => {
    const channelModes = new ChannelModeService(createInMemoryChannelRepo({ youtube: "live" }), {
      liveEnabled: () => true,
    });
    const outbox = new InMemoryShortsOutbox();
    const idempotency = new InMemoryShortsIdempotencyStore();
    const adapters = createDefaultShortsAdapters({
      youtube_shorts: {
        platform: "youtube_shorts",
        channel: "youtube",
        officialApi: "YouTube Data API v3",
        async publish({ short, hashtags, mode }) {
          expect(mode).toBe("live");
          return {
            platform: "youtube_shorts",
            channel: "youtube",
            officialApi: "YouTube Data API v3",
            mode,
            dryRun: false,
            status: "published",
            externalPostId: `yt_${short.shortId}`,
            appliedHashtags: hashtags,
            captionText: short.hook,
          };
        },
      },
    });

    const fakeRun: MediaPipelineRun = {
      id: "mpr_den59_bridge",
      kind: "media_shorts",
      trigger: "api",
      status: "awaiting_approval",
      publishEnabled: false,
      startedAt: "2026-12-13T01:00:00Z",
      finishedAt: "2026-12-13T01:00:30Z",
      outputPath: "renders/mpr_den59_bridge.mp4",
      configFingerprint: "abc12345",
      seed: "ev-charging-eu",
      stages: [
        {
          name: "script_dialogue",
          status: "success",
          startedAt: null,
          finishedAt: null,
          durationMs: 10,
          output: {
            script_text: "Avrupa şarj istasyonlarında kWh şeffaflığı başlıyor.",
          },
        },
        {
          name: "render_9x16",
          status: "success",
          startedAt: null,
          finishedAt: null,
          durationMs: 20,
          output: {
            output_path: "renders/mpr_den59_bridge.mp4",
            renditions: [{ name: "shorts_9x16", width: 1080, height: 1920, durationS: 38 }],
          },
        },
      ],
    };

    const pkgInput = buildShortPackageFromMediaRun(fakeRun, {
      articleId: "art_bridge_1",
      sourceUrl: "https://example.org/bridge-ev",
      hook: "Şarj tarifelerinde yeni şeffaflık kuralı",
      hashtags: ["#Şarj", "#EVHaber"],
    });
    const service = new ShortsPublishingService(adapters, { channelModes, idempotency, outbox });
    const res = await service.publish({
      idempotencyKey: "idem-yt-1",
      short: pkgInput,
      platforms: ["youtube_shorts"],
      requestedMode: "live",
      approval: {
        status: "approved",
        approvedBy: "owner",
        approvedAt: "2026-12-13T01:05:00Z",
        confirmationPhrase: shortsApprovalConfirmationPhrase(pkgInput.shortId),
      },
    });
    expect(res.dryRun).toBe(false);
    expect(res.results[0].externalPostId).toBe(`yt_${pkgInput.shortId}`);
  });
});
