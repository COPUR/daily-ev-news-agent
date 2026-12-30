import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  EvNewsFeedFreshnessSlaAuditTrailGuardService,
  FRESHNESS_SLA_AUDIT_DEFAULTS,
  FeedFreshnessSlaAuditError,
  createInMemoryFreshnessSlaAuditPorts,
  parseFreshnessSlaAuditConfig,
} from "../src/services/freshnessSlaAuditTrailGuard.js";

describe("DEN-188 EV news feed freshness SLA check & stale-article suppression: audit trail", () => {
  it("parses Twelve-Factor freshness SLA audit config safely without blank-env coercion", () => {
    expect(parseFreshnessSlaAuditConfig({}, {})).toEqual({
      freshnessWindowHours: FRESHNESS_SLA_AUDIT_DEFAULTS.freshnessWindowHours,
      maxFutureSkewMinutes: FRESHNESS_SLA_AUDIT_DEFAULTS.maxFutureSkewMinutes,
      maxChainEntries: FRESHNESS_SLA_AUDIT_DEFAULTS.maxChainEntries,
    });

    expect(
      parseFreshnessSlaAuditConfig(
        {},
        {
          DEN_FEED_FRESHNESS_AUDIT_SLA_HOURS: "   ",
          DEN_FEED_FRESHNESS_AUDIT_MAX_FUTURE_SKEW_MINUTES: "",
          DEN_FEED_FRESHNESS_AUDIT_MAX_CHAIN_ENTRIES: " ",
        },
      ),
    ).toEqual({
      freshnessWindowHours: 24,
      maxFutureSkewMinutes: 15,
      maxChainEntries: 2048,
    });

    expect(
      parseFreshnessSlaAuditConfig(
        {},
        {
          DEN_FEED_FRESHNESS_AUDIT_SLA_HOURS: "48",
          DEN_FEED_FRESHNESS_AUDIT_MAX_FUTURE_SKEW_MINUTES: "0",
          DEN_FEED_FRESHNESS_AUDIT_MAX_CHAIN_ENTRIES: "512",
        },
      ),
    ).toEqual({
      freshnessWindowHours: 48,
      maxFutureSkewMinutes: 0,
      maxChainEntries: 512,
    });
  });

  it("evaluates fresh digests atomically, builds a SHA-256 hash-chained audit trail, and enforces FSM state transitions", async () => {
    const ports = createInMemoryFreshnessSlaAuditPorts();
    let tick = Date.parse("2026-12-30T12:45:00.000Z");
    const service = new EvNewsFeedFreshnessSlaAuditTrailGuardService(ports.store, ports.outbox, {
      freshnessWindowHours: 24,
      maxFutureSkewMinutes: 15,
      now: () => {
        tick += 1000;
        return new Date(tick);
      },
    });

    const selected = await service.evaluateAndAuditFreshDigest({
      digestId: " den188-digest-1 ",
      actorRole: "ingestion-worker",
      correlationId: "corr-1",
      articles: [
        {
          articleId: " art-1 ",
          title: "EV Charging Expansion",
          sourceUrl: "https://electrek.co/2026/12/30/expansion",
          publishedAt: "2026-12-30T08:00:00.000Z",
        },
        {
          articleId: "art-2",
          title: "Battery Swap Rollout",
          sourceUrl: "https://insideevs.com/news/swap",
          publishedAt: "2026-12-30T12:30:00.000Z",
        },
      ],
    });

    expect(selected.digestId).toBe("den188-digest-1");
    expect(selected.state).toBe("SELECTED");
    expect(selected.selectedCount).toBe(2);
    expect(selected.selectedArticleIds).toEqual(["art-1", "art-2"]);
    expect(selected.auditEntryHash).toMatch(/^[a-f0-9]{64}$/);
    expect(selected.sequence).toBe(1);

    const published = await service.transitionDigestState({
      digestId: "den188-digest-1",
      targetState: "PUBLISHED",
      actorRole: "owner",
      correlationId: "corr-2",
      justification: "Owner approved verified fresh digest",
    });
    expect(published.fromState).toBe("SELECTED");
    expect(published.toState).toBe("PUBLISHED");
    expect(published.sequence).toBe(2);

    const trail = await service.getAuditTrailForDigest("den188-digest-1");
    expect(trail).toHaveLength(2);
    expect(trail[1].prevHash).toBe(trail[0].entryHash);

    expect(await service.verifyAuditChain()).toEqual({ valid: true, checkedCount: 2 });
    await expect(service.assertAuditChainIntegrity()).resolves.toEqual({ valid: true, checkedCount: 2 });

    // Illegal transition PUBLISHED -> SUPPRESSED fails closed
    await expect(
      service.transitionDigestState({
        digestId: "den188-digest-1",
        targetState: "SUPPRESSED",
        actorRole: "owner",
        justification: "Cannot suppress after publish",
      }),
    ).rejects.toMatchObject({ code: "INVALID_STATE_TRANSITION" });

    // Missing digest fails closed
    await expect(
      service.transitionDigestState({
        digestId: "missing-digest",
        targetState: "PUBLISHED",
        actorRole: "owner",
      }),
    ).rejects.toMatchObject({ code: "DIGEST_NOT_FOUND" });
  });

  it("fails closed on invalid inputs and stale/missing/invalid/future timestamps with suppression telemetry, audit trail, and owner override", async () => {
    const ports = createInMemoryFreshnessSlaAuditPorts();
    const service = new EvNewsFeedFreshnessSlaAuditTrailGuardService(ports.store, ports.outbox, {
      freshnessWindowHours: 24,
      maxFutureSkewMinutes: 15,
      now: () => new Date("2026-12-30T12:45:00.000Z"),
    });

    await expect(
      service.evaluateAndAuditFreshDigest({
        digestId: "d1",
        actorRole: "   ",
        articles: [{ articleId: "a1", title: "T", sourceUrl: "https://electrek.co/1", publishedAt: "2026-12-30T10:00:00.000Z" }],
      }),
    ).rejects.toMatchObject({ code: "INVALID_ACTOR" });

    await expect(
      service.evaluateAndAuditFreshDigest({
        digestId: " ",
        actorRole: "ingestion-worker",
        articles: [{ articleId: "a1", title: "T", sourceUrl: "https://electrek.co/1", publishedAt: "2026-12-30T10:00:00.000Z" }],
      }),
    ).rejects.toMatchObject({ code: "EMPTY_DIGEST" });

    await expect(
      service.evaluateAndAuditFreshDigest({
        digestId: "d-empty",
        actorRole: "ingestion-worker",
        articles: [],
      }),
    ).rejects.toMatchObject({ code: "EMPTY_DIGEST" });

    await expect(
      service.evaluateAndAuditFreshDigest({
        digestId: "d-blank-id",
        actorRole: "ingestion-worker",
        articles: [{ articleId: "  ", title: "No ID", sourceUrl: "https://electrek.co/1", publishedAt: "2026-12-30T10:00:00.000Z" }],
      }),
    ).rejects.toMatchObject({ code: "MISSING_ARTICLE_ID" });

    await expect(
      service.evaluateAndAuditFreshDigest({
        digestId: "d-stale",
        actorRole: "ingestion-worker",
        articles: [
          { articleId: "ok-1", title: "Fresh", sourceUrl: "https://electrek.co/ok", publishedAt: "2026-12-30T10:00:00.000Z" },
          { articleId: "old-1", title: "Old", sourceUrl: "https://electrek.co/old", publishedAt: "2026-12-28T09:00:00.000Z" },
        ],
      }),
    ).rejects.toMatchObject({ code: "STALE_ARTICLE" });

    await expect(
      service.evaluateAndAuditFreshDigest({
        digestId: "d-missing-ts",
        actorRole: "ingestion-worker",
        articles: [{ articleId: "m1", title: "Missing", sourceUrl: "https://electrek.co/m" }],
      }),
    ).rejects.toMatchObject({ code: "MISSING_TIMESTAMP" });

    await expect(
      service.evaluateAndAuditFreshDigest({
        digestId: "d-invalid-ts",
        actorRole: "ingestion-worker",
        articles: [{ articleId: "i1", title: "Invalid", sourceUrl: "https://electrek.co/i", publishedAt: "bad-date" }],
      }),
    ).rejects.toMatchObject({ code: "INVALID_TIMESTAMP" });

    await expect(
      service.evaluateAndAuditFreshDigest({
        digestId: "d-future-ts",
        actorRole: "ingestion-worker",
        articles: [{ articleId: "f1", title: "Future", sourceUrl: "https://electrek.co/f", publishedAt: "2026-12-30T15:00:00.000Z" }],
      }),
    ).rejects.toBeInstanceOf(FeedFreshnessSlaAuditError);

    expect(await ports.store.listSelectedArticles()).toHaveLength(0);
    expect((await ports.store.listSuppressionTelemetry()).map((t) => t.reason)).toEqual([
      "MISSING_ARTICLE_ID",
      "STALE_ARTICLE",
      "MISSING_TIMESTAMP",
      "INVALID_TIMESTAMP",
      "FUTURE_TIMESTAMP",
    ]);

    // Non-owner cannot override a suppressed digest
    await expect(
      service.transitionDigestState({
        digestId: "d-stale",
        targetState: "SELECTED",
        actorRole: "ingestion-worker",
        justification: "Unauthorized override",
      }),
    ).rejects.toMatchObject({ code: "INVALID_STATE_TRANSITION" });

    // Owner without justification cannot override
    await expect(
      service.transitionDigestState({
        digestId: "d-stale",
        targetState: "SELECTED",
        actorRole: "owner",
        justification: "  ",
      }),
    ).rejects.toMatchObject({ code: "INVALID_STATE_TRANSITION" });

    // Owner with justification overrides suppressed digest -> SELECTED
    const override = await service.transitionDigestState({
      digestId: "d-stale",
      targetState: "SELECTED",
      actorRole: "owner",
      justification: "Owner approved retrospective special edition",
    });
    expect(override.fromState).toBe("SUPPRESSED");
    expect(override.toState).toBe("SELECTED");

    // Selected digest may also be suppressed prior to publication
    const postSuppress = await service.transitionDigestState({
      digestId: "d-stale",
      targetState: "SUPPRESSED",
      actorRole: "owner",
    });
    expect(postSuppress.fromState).toBe("SELECTED");
    expect(postSuppress.toState).toBe("SUPPRESSED");

    expect(await service.verifyAuditChain()).toEqual({ valid: true, checkedCount: 7 });
  });

  it("supports auditable non-blocking pipeline filtering, detects hash-chain tampering, and enforces chain capacity", async () => {
    const ports = createInMemoryFreshnessSlaAuditPorts();
    const service = new EvNewsFeedFreshnessSlaAuditTrailGuardService(ports.store, ports.outbox, {
      freshnessWindowHours: 12,
      maxChainEntries: 2,
      now: () => new Date("2026-12-30T12:45:00.000Z"),
    });

    await expect(service.filterFreshArticlesWithAudit(" ", "ingestion-worker", [])).rejects.toMatchObject({
      code: "EMPTY_DIGEST",
    });
    await expect(service.filterFreshArticlesWithAudit("d1", "  ", [])).rejects.toMatchObject({
      code: "INVALID_ACTOR",
    });

    const freshCandidate = {
      articleId: "f1",
      title: "Fresh Story",
      sourceUrl: "https://electrek.co/1",
      publishedAt: "2026-12-30T06:00:00.000Z",
    };
    const filtered = await service.filterFreshArticlesWithAudit("filter-digest-1", "ingestion-worker", [
      freshCandidate,
      { articleId: "s1", title: "Old Story", sourceUrl: "https://electrek.co/2", publishedAt: "2026-12-29T10:00:00.000Z" },
    ]);
    expect(filtered.fresh.map((a) => a.articleId)).toEqual(["f1"]);
    expect(filtered.suppressed).toHaveLength(1);
    expect(filtered.suppressed[0].reason).toBe("STALE_ARTICLE");
    freshCandidate.title = "Mutated";
    expect(filtered.fresh[0].title).toBe("Fresh Story");

    // Second entry succeeds (sequence 2 == maxChainEntries)
    await service.filterFreshArticlesWithAudit("filter-digest-2", "ingestion-worker", [
      { articleId: "f2", title: "Fresh 2", sourceUrl: "https://electrek.co/3", publishedAt: "2026-12-30T11:00:00.000Z" },
    ]);

    // Third entry exceeds maxChainEntries -> AUDIT_CHAIN_TAMPERED
    await expect(
      service.filterFreshArticlesWithAudit("filter-digest-3", "ingestion-worker", [
        { articleId: "f3", title: "Fresh 3", sourceUrl: "https://electrek.co/4", publishedAt: "2026-12-30T11:30:00.000Z" },
      ]),
    ).rejects.toMatchObject({ code: "AUDIT_CHAIN_TAMPERED" });

    // Transition input guards
    await expect(
      service.transitionDigestState({ digestId: "d1", targetState: "PUBLISHED", actorRole: " " }),
    ).rejects.toMatchObject({ code: "INVALID_ACTOR" });
    await expect(
      service.transitionDigestState({ digestId: " ", targetState: "PUBLISHED", actorRole: "owner" }),
    ).rejects.toMatchObject({ code: "EMPTY_DIGEST" });

    // Tamper detection: entryHash, prevHash, and sequence gap
    ports.tamperAuditEntryForTest(1, { prevHash: "e".repeat(64) });
    expect((await service.verifyAuditChain()).valid).toBe(false);
    await expect(service.assertAuditChainIntegrity()).rejects.toMatchObject({ code: "AUDIT_CHAIN_TAMPERED" });

    ports.tamperAuditEntryForTest(0, { actorRole: "spoofed" });
    expect((await service.verifyAuditChain()).brokenAtSequence).toBe(1);

    ports.tamperAuditEntryForTest(0, { sequence: 42 });
    expect((await service.verifyAuditChain()).brokenAtSequence).toBe(42);

    // Default clock path check
    const defaultClockPorts = createInMemoryFreshnessSlaAuditPorts();
    const defaultClockService = new EvNewsFeedFreshnessSlaAuditTrailGuardService(
      defaultClockPorts.store,
      defaultClockPorts.outbox,
    );
    const liveResult = await defaultClockService.evaluateAndAuditFreshDigest({
      digestId: "live-clock-digest",
      actorRole: "ingestion-worker",
      articles: [
        {
          articleId: "live-1",
          title: "Live Fresh Story",
          sourceUrl: "https://electrek.co/live",
          publishedAt: new Date(Date.now() - 60_000).toISOString(),
        },
      ],
    });
    expect(liveResult.state).toBe("SELECTED");
    expect(defaultClockPorts.outboxEvents()).toHaveLength(1);
  });

  it("documents DEN_FEED_FRESHNESS_AUDIT_* environment variables in nodejs/.env.example (12-Factor Factor III)", () => {
    const envExamplePath = path.resolve(process.cwd(), ".env.example");
    const envExample = fs.readFileSync(envExamplePath, "utf8");
    expect(envExample).toMatch(/^DEN_FEED_FRESHNESS_AUDIT_SLA_HOURS=24$/m);
    expect(envExample).toMatch(/^DEN_FEED_FRESHNESS_AUDIT_MAX_FUTURE_SKEW_MINUTES=15$/m);
    expect(envExample).toMatch(/^DEN_FEED_FRESHNESS_AUDIT_MAX_CHAIN_ENTRIES=2048$/m);
  });
});
