import { describe, expect, it, vi } from "vitest";
import {
  CHERRY_PICK_FORMULA_DOC,
  CHERRY_PICK_THREAD_LIMITS,
  CherryPickThreadError,
  CherryPickThreadGateError,
  CherryPickThreadService,
  cherryPickApprovalConfirmationPhrase,
  computeCherryPickEngagementScore,
  createInMemoryCherryPickThreadPorts,
  resolveCherryPickMaxCharsFromEnv,
  type CherryPickCandidateInput,
} from "../src/services/cherryPickThread/index.js";

function sampleCandidates(): CherryPickCandidateInput[] {
  return [
    {
      articleId: "art-battery",
      title: "Solid-state separator prototype doubles energy density at -20C",
      summary:
        "European cell consortium reported 410 Wh/kg pack validation across 800 fast-charge cycles with ceramic electrolyte.",
      sourceName: "Battery Review",
      sourceUrl: "https://batteryreview.example/solid-state",
      subdomain: "battery-pack",
      trendVelocity: 9.0,
      sourceQuality: 0.95,
    },
    {
      articleId: "art-grid",
      title: "Megawatt truck charging corridor opens across Benelux ports",
      summary: "Five logistics hubs energized 1.2 MW CCS connectors tied to utility battery buffers.",
      sourceName: "GridEV",
      sourceUrl: "https://gridev.example/megawatt-corridor",
      subdomain: "charging-infra",
      trendVelocity: 7.0,
      sourceQuality: 0.85,
    },
    {
      articleId: "art-trim",
      title: "City EV dealer updates showroom hours",
      summary: "Weekend test drive hours extend by thirty minutes.",
      sourceName: "LocalAuto",
      sourceUrl: "https://localauto.example/hours",
      subdomain: "retail",
      trendVelocity: 1.0,
      sourceQuality: 0.4,
    },
  ];
}

describe("DEN-70 engagement-scored cherry-pick, newsletter & X thread composer", () => {
  it("documents and computes deterministic engagement score from trend velocity, subdomain weight, and source quality", () => {
    expect(CHERRY_PICK_FORMULA_DOC).toContain("trendVelocity");
    expect(CHERRY_PICK_FORMULA_DOC).toContain("subdomainWeight");
    expect(CHERRY_PICK_FORMULA_DOC).toContain("sourceQuality");

    const high = computeCherryPickEngagementScore({
      trendVelocity: 9.0,
      subdomainWeight: 1.6,
      sourceQuality: 0.95,
    });
    const low = computeCherryPickEngagementScore({
      trendVelocity: 3.0,
      subdomainWeight: 1.0,
      sourceQuality: 0.5,
    });
    expect(high).toBeGreaterThan(low);
    expect(() =>
      computeCherryPickEngagementScore({ trendVelocity: -1, subdomainWeight: 1, sourceQuality: 0.5 }),
    ).toThrow(CherryPickThreadError);
  });

  it("resolves X character limit from env safely and clamps invalid overrides", () => {
    expect(resolveCherryPickMaxCharsFromEnv({ X_PREMIUM_POST_MAX_CHARACTERS: "420" })).toBe(420);
    expect(resolveCherryPickMaxCharsFromEnv({ DAILY_POST_MAX_CHARACTERS: "280" })).toBe(280);
    expect(() => resolveCherryPickMaxCharsFromEnv({ X_PREMIUM_POST_MAX_CHARACTERS: "120" })).toThrow(
      CherryPickThreadError,
    );
  });

  it("ranks candidates, assembles attributed one-post-per-item thread within maxChars, defaults to dry-run, and stays within I/O budget", async () => {
    const publishSpy = vi.fn();
    const ports = createInMemoryCherryPickThreadPorts({
      onPublishPost: async (req) => {
        publishSpy(req);
        return { postId: "999", url: "https://x.com/ev_news/status/999" };
      },
    });
    const putSpy = vi.spyOn(ports.repo, "put");
    const service = new CherryPickThreadService(ports.repo, ports.outbox, ports.transport);

    const result = await service.run({
      runId: "den70-unit-dryrun",
      idempotencyKey: "idem-den70-unit-1",
      editionDate: "2026-12-17",
      candidates: sampleCandidates(),
      subdomainWeights: { "battery-pack": 1.6, "charging-infra": 1.2, retail: 0.6 },
      maxItems: 2,
      maxCharsPerPost: 280,
    });

    expect(result.pickedItems.map((i) => i.articleId)).toEqual(["art-battery", "art-grid"]);
    expect(result.newsletter.items).toHaveLength(2);
    expect(result.thread.posts).toHaveLength(3);
    expect(result.thread.posts[0].postType).toBe("root");
    expect(result.thread.posts[1].inReplyToPostIndex).toBe(0);
    expect(result.thread.posts[2].inReplyToPostIndex).toBe(1);
    for (const post of result.thread.posts) {
      expect(post.text.length).toBeLessThanOrEqual(280);
    }
    expect(result.thread.posts[1].text).toContain("Battery Review");
    expect(result.thread.posts[2].text).toContain("GridEV");
    expect(result.dispatch.status).toBe("dry_run_preview");
    expect(publishSpy).toHaveBeenCalledTimes(0); // I/O budget: 0 live outbound calls in dry-run
    expect(putSpy).toHaveBeenCalledTimes(1);
    expect(ports.outboxEvents().map((e) => e.type)).toEqual(["den.cherrypick.thread.prepared.v1"]);
  });

  it("enforces fail-closed DEN-62 approval gate & channelEnabled flag and dispatches idempotently when approved", async () => {
    let seq = 5000;
    const publishCalls: Array<{ text: string; replyToPostId: string | null }> = [];
    const ports = createInMemoryCherryPickThreadPorts({
      onPublishPost: async (req) => {
        publishCalls.push({ text: req.text, replyToPostId: req.replyToPostId });
        seq += 1;
        return { postId: String(seq), url: `https://x.com/ev_news/status/${seq}` };
      },
    });
    const service = new CherryPickThreadService(ports.repo, ports.outbox, ports.transport);

    await expect(
      service.run({
        runId: "den70-held",
        idempotencyKey: "idem-den70-unit-2",
        editionDate: "2026-12-17",
        candidates: sampleCandidates(),
        maxItems: 2,
        dryRun: false,
        channelEnabled: true,
        humanApproval: { approved: false },
      }),
    ).rejects.toThrow(CherryPickThreadGateError);
    expect(publishCalls).toHaveLength(0);

    await expect(
      service.run({
        runId: "den70-channel-off",
        idempotencyKey: "idem-den70-unit-3",
        editionDate: "2026-12-17",
        candidates: sampleCandidates(),
        maxItems: 2,
        dryRun: false,
        channelEnabled: false,
        humanApproval: {
          approved: true,
          approvedBy: "owner",
          confirmationPhrase: cherryPickApprovalConfirmationPhrase("den70-channel-off"),
        },
      }),
    ).rejects.toThrow(CherryPickThreadGateError);
    expect(publishCalls).toHaveLength(0);

    const liveCommand = {
      runId: "den70-live",
      idempotencyKey: "idem-den70-unit-4",
      editionDate: "2026-12-17",
      candidates: sampleCandidates(),
      subdomainWeights: { "battery-pack": 1.6, "charging-infra": 1.2 },
      maxItems: 2,
      maxCharsPerPost: 280,
      dryRun: false,
      channelEnabled: true,
      humanApproval: {
        approved: true,
        approvedBy: "owner",
        confirmationPhrase: cherryPickApprovalConfirmationPhrase("den70-live"),
      },
    };
    const first = await service.run(liveCommand);
    const replay = await service.run(liveCommand);

    expect(first.dispatch.status).toBe("dispatched");
    expect(publishCalls).toHaveLength(3);
    expect(publishCalls[0].replyToPostId).toBeNull();
    expect(publishCalls[1].replyToPostId).toBe("5001");
    expect(publishCalls[2].replyToPostId).toBe("5002");
    expect(replay.dispatch.publishedPostIds).toEqual(["5001", "5002", "5003"]);
    expect(publishCalls).toHaveLength(3); // No extra outbound calls on idempotent replay
  });

  it("enforces bounded candidate pool and kill-switch flag", async () => {
    const ports = createInMemoryCherryPickThreadPorts();
    const disabledService = new CherryPickThreadService(ports.repo, ports.outbox, ports.transport, {
      enabled: false,
    });
    await expect(
      disabledService.run({
        runId: "den70-disabled",
        idempotencyKey: "idem-den70-unit-5",
        editionDate: "2026-12-17",
        candidates: sampleCandidates(),
      }),
    ).rejects.toThrow(CherryPickThreadError);

    const activeService = new CherryPickThreadService(ports.repo, ports.outbox, ports.transport);
    const oversizedPool = Array.from({ length: CHERRY_PICK_THREAD_LIMITS.maxCandidateItems + 1 }, (_, i) => ({
      ...sampleCandidates()[0],
      articleId: `art-${i}`,
    }));
    await expect(
      activeService.run({
        runId: "den70-oversized",
        idempotencyKey: "idem-den70-unit-6",
        editionDate: "2026-12-17",
        candidates: oversizedPool,
      }),
    ).rejects.toThrow(CherryPickThreadError);
  });

  it("handles in-memory transport defaults, duplicate/empty/env edge cases, and kill-switch env parsing", async () => {
    const defaultPorts = createInMemoryCherryPickThreadPorts();
    const dryRes = await defaultPorts.transport.publishPost({
      runId: "r-default",
      postIndex: 0,
      text: "preview",
      replyToPostId: null,
      dryRun: true,
    });
    expect(dryRes).toEqual({ postId: "dry-1", url: null });

    for (let i = 0; i < CHERRY_PICK_THREAD_LIMITS.maxOutboxEvents + 2; i += 1) {
      await defaultPorts.outbox.append({
        specversion: "1.0",
        id: `ev-${i}`,
        source: "/den/services/cherry-pick-thread",
        type: "den.cherrypick.thread.prepared.v1",
        subject: "s",
        time: new Date().toISOString(),
        datacontenttype: "application/json",
        data: { i },
      });
    }
    expect(defaultPorts.outboxEvents()).toHaveLength(CHERRY_PICK_THREAD_LIMITS.maxOutboxEvents);

    const envDisabledService = new CherryPickThreadService(
      defaultPorts.repo,
      defaultPorts.outbox,
      defaultPorts.transport,
      { envSource: { CHERRY_PICK_THREAD_ENABLED: "false", X_POST_MAX_CHARS: "300" } },
    );
    await expect(
      envDisabledService.run({
        runId: "r1",
        idempotencyKey: "idem-env-off",
        editionDate: "2026-12-17",
        candidates: sampleCandidates(),
      }),
    ).rejects.toThrow(CherryPickThreadError);

    expect(resolveCherryPickMaxCharsFromEnv({ X_POST_MAX_CHARS: "300" })).toBe(300);

    const activeService = new CherryPickThreadService(
      defaultPorts.repo,
      defaultPorts.outbox,
      defaultPorts.transport,
      { envSource: { X_POST_MAX_CHARS: "280" } },
    );
    await expect(
      activeService.run({
        runId: "",
        idempotencyKey: "idem-bad",
        editionDate: "2026-12-17",
        candidates: sampleCandidates(),
      }),
    ).rejects.toThrow(CherryPickThreadError);

    await expect(
      activeService.run({
        runId: "r-empty",
        idempotencyKey: "idem-empty",
        editionDate: "2026-12-17",
        candidates: [],
      }),
    ).rejects.toThrow(CherryPickThreadError);

    const dup = sampleCandidates()[0];
    await expect(
      activeService.run({
        runId: "r-dup",
        idempotencyKey: "idem-dup",
        editionDate: "2026-12-17",
        candidates: [dup, dup],
      }),
    ).rejects.toThrow(CherryPickThreadError);

    await expect(
      activeService.run({
        runId: "r-bad-max",
        idempotencyKey: "idem-bad-max",
        editionDate: "2026-12-17",
        candidates: sampleCandidates(),
        maxItems: 1.5,
      }),
    ).rejects.toThrow(CherryPickThreadError);

    await expect(
      activeService.run({
        runId: "r-bad-chars",
        idempotencyKey: "idem-bad-chars",
        editionDate: "2026-12-17",
        candidates: sampleCandidates(),
        maxCharsPerPost: 280.5,
      }),
    ).rejects.toThrow(CherryPickThreadError);
  });
});
