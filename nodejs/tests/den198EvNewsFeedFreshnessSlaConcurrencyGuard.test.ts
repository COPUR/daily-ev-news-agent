import { describe, expect, it } from "vitest";
import {
  EvNewsFeedFreshnessSlaConcurrencyGuardService,
  FRESHNESS_SLA_CONCURRENCY_DEFAULTS,
  FeedFreshnessSlaConcurrencyError,
  createInMemoryFreshnessSlaConcurrencyPorts,
  resolveFreshnessSlaConcurrencyConfigFromEnv,
} from "../src/services/freshnessSlaConcurrencyGuard.js";

function buildService(options?: {
  initialNow?: string;
  freshnessWindowHours?: number;
  maxFutureSkewMinutes?: number;
  leaseTtlMs?: number;
  maxInFlight?: number;
  maxRetries?: number;
  maxOutboxEvents?: number;
}) {
  let nowMs = Date.parse(options?.initialNow ?? "2026-12-30T12:45:00.000Z");
  const ports = createInMemoryFreshnessSlaConcurrencyPorts({
    maxOutboxEvents: options?.maxOutboxEvents,
  });
  const service = new EvNewsFeedFreshnessSlaConcurrencyGuardService(ports.store, ports.outbox, {
    freshnessWindowHours: options?.freshnessWindowHours ?? 24,
    maxFutureSkewMinutes: options?.maxFutureSkewMinutes ?? 15,
    leaseTtlMs: options?.leaseTtlMs ?? 30_000,
    maxInFlight: options?.maxInFlight ?? 4,
    maxRetries: options?.maxRetries ?? 2,
    now: () => new Date(nowMs),
  });
  return {
    ports,
    service,
    advanceMs(deltaMs: number) {
      nowMs += deltaMs;
    },
  };
}

describe("DEN-198 EV news feed freshness SLA concurrency guard", () => {
  describe("Twelve-Factor environment configuration", () => {
    it("resolves safe defaults when environment variables are omitted", () => {
      const cfg = resolveFreshnessSlaConcurrencyConfigFromEnv({});
      expect(cfg).toEqual({
        freshnessWindowHours: FRESHNESS_SLA_CONCURRENCY_DEFAULTS.freshnessWindowHours,
        maxFutureSkewMinutes: FRESHNESS_SLA_CONCURRENCY_DEFAULTS.maxFutureSkewMinutes,
        leaseTtlMs: FRESHNESS_SLA_CONCURRENCY_DEFAULTS.leaseTtlMs,
        maxInFlight: FRESHNESS_SLA_CONCURRENCY_DEFAULTS.maxInFlight,
        maxRetries: FRESHNESS_SLA_CONCURRENCY_DEFAULTS.maxRetries,
      });
    });

    it("parses valid Twelve-Factor overrides from environment", () => {
      const cfg = resolveFreshnessSlaConcurrencyConfigFromEnv({
        DEN_FEED_FRESHNESS_CONCURRENCY_SLA_HOURS: "12",
        DEN_FEED_FRESHNESS_CONCURRENCY_MAX_FUTURE_SKEW_MINUTES: "5",
        DEN_FEED_FRESHNESS_CONCURRENCY_LEASE_TTL_MS: "15000",
        DEN_FEED_FRESHNESS_CONCURRENCY_MAX_IN_FLIGHT: "8",
        DEN_FEED_FRESHNESS_CONCURRENCY_MAX_RETRIES: "3",
      });
      expect(cfg).toEqual({
        freshnessWindowHours: 12,
        maxFutureSkewMinutes: 5,
        leaseTtlMs: 15_000,
        maxInFlight: 8,
        maxRetries: 3,
      });
    });

    it("fails closed on out-of-range or malformed environment values", () => {
      expect(() =>
        resolveFreshnessSlaConcurrencyConfigFromEnv({
          DEN_FEED_FRESHNESS_CONCURRENCY_SLA_HOURS: "0",
        }),
      ).toThrowError(FeedFreshnessSlaConcurrencyError);

      expect(() =>
        resolveFreshnessSlaConcurrencyConfigFromEnv({
          DEN_FEED_FRESHNESS_CONCURRENCY_MAX_FUTURE_SKEW_MINUTES: "999",
        }),
      ).toThrowError(FeedFreshnessSlaConcurrencyError);

      expect(() =>
        resolveFreshnessSlaConcurrencyConfigFromEnv({
          DEN_FEED_FRESHNESS_CONCURRENCY_LEASE_TTL_MS: "50",
        }),
      ).toThrowError(FeedFreshnessSlaConcurrencyError);

      expect(() =>
        resolveFreshnessSlaConcurrencyConfigFromEnv({
          DEN_FEED_FRESHNESS_CONCURRENCY_MAX_IN_FLIGHT: "abc",
        }),
      ).toThrowError(FeedFreshnessSlaConcurrencyError);

      expect(() =>
        resolveFreshnessSlaConcurrencyConfigFromEnv({
          DEN_FEED_FRESHNESS_CONCURRENCY_MAX_RETRIES: "-1",
        }),
      ).toThrowError(FeedFreshnessSlaConcurrencyError);
    });
  });

  describe("Freshness SLA validation and fail-closed suppression", () => {
    it("commits fresh articles atomically with version 1 and monotonic fencing token", async () => {
      const { service, ports } = buildService();
      const result = await service.evaluateAndSelectFreshDigest({
        digestId: "den-198-digest-ok",
        actorRole: "ingestion-worker",
        workerId: "worker-1",
        correlationId: "corr-ok",
        articles: [
          {
            articleId: "art-1",
            title: "Battery Recycling Plant Opens",
            sourceUrl: "https://electrek.co/2026/12/30/recycling",
            publishedAt: "2026-12-30T10:00:00.000Z",
          },
          {
            articleId: "art-2",
            title: "EV Charging Roaming Standard Approved",
            sourceUrl: "https://insideevs.com/2026/12/30/roaming",
            publishedAt: "2026-12-30T12:45:00.000Z",
          },
        ],
      });

      expect(result.state).toBe("SELECTED");
      expect(result.selectedCount).toBe(2);
      expect(result.version).toBe(1);
      expect(result.fencingToken).toBe(1);
      expect(await ports.store.listSelectedArticles()).toHaveLength(2);
      expect(await ports.store.getLease("den-198-digest-ok")).toBeNull();
    });

    it("rejects empty digest, invalid actor role, invalid workerId, missing/duplicate articleId", async () => {
      const { service } = buildService();

      await expect(
        service.evaluateAndSelectFreshDigest({
          digestId: "   ",
          actorRole: "ingestion-worker",
          workerId: "w-1",
          articles: [
            {
              articleId: "a1",
              title: "Fresh",
              sourceUrl: "https://electrek.co/fresh",
              publishedAt: "2026-12-30T12:00:00.000Z",
            },
          ],
        }),
      ).rejects.toMatchObject({ code: "EMPTY_DIGEST" });

      await expect(
        service.evaluateAndSelectFreshDigest({
          digestId: "d-empty",
          actorRole: "ingestion-worker",
          workerId: "w-1",
          articles: [],
        }),
      ).rejects.toMatchObject({ code: "EMPTY_DIGEST" });

      await expect(
        service.evaluateAndSelectFreshDigest({
          digestId: "d-actor",
          actorRole: "anonymous-guest",
          workerId: "w-1",
          articles: [
            {
              articleId: "a1",
              title: "Fresh",
              sourceUrl: "https://electrek.co/fresh",
              publishedAt: "2026-12-30T12:00:00.000Z",
            },
          ],
        }),
      ).rejects.toMatchObject({ code: "INVALID_ACTOR" });

      await expect(
        service.evaluateAndSelectFreshDigest({
          digestId: "d-missing-id",
          actorRole: "owner",
          workerId: "w-1",
          articles: [
            {
              articleId: "   ",
              title: "Missing ID",
              sourceUrl: "https://electrek.co/missing",
              publishedAt: "2026-12-30T12:00:00.000Z",
            },
          ],
        }),
      ).rejects.toMatchObject({ code: "MISSING_ARTICLE_ID" });

      await expect(
        service.evaluateAndSelectFreshDigest({
          digestId: "d-dup-id",
          actorRole: "owner",
          workerId: "w-1",
          articles: [
            {
              articleId: "dup-1",
              title: "Article One",
              sourceUrl: "https://electrek.co/1",
              publishedAt: "2026-12-30T12:00:00.000Z",
            },
            {
              articleId: "dup-1",
              title: "Article Duplicate",
              sourceUrl: "https://electrek.co/2",
              publishedAt: "2026-12-30T12:10:00.000Z",
            },
          ],
        }),
      ).rejects.toMatchObject({ code: "DUPLICATE_ARTICLE_ID" });
    });

    it("suppresses missing, invalid, stale, and future-skewed timestamps with zero partial writes", async () => {
      const { service, ports } = buildService();

      await expect(
        service.evaluateAndSelectFreshDigest({
          digestId: "d-missing-ts",
          actorRole: "ingestion-worker",
          workerId: "w-1",
          articles: [
            {
              articleId: "a-missing-ts",
              title: "No Date",
              sourceUrl: "https://electrek.co/no-date",
              publishedAt: null,
            },
          ],
        }),
      ).rejects.toMatchObject({ code: "MISSING_TIMESTAMP" });

      await expect(
        service.evaluateAndSelectFreshDigest({
          digestId: "d-invalid-ts",
          actorRole: "ingestion-worker",
          workerId: "w-1",
          articles: [
            {
              articleId: "a-invalid-ts",
              title: "Bad Date",
              sourceUrl: "https://electrek.co/bad-date",
              publishedAt: "not-a-timestamp",
            },
          ],
        }),
      ).rejects.toMatchObject({ code: "INVALID_TIMESTAMP" });

      await expect(
        service.evaluateAndSelectFreshDigest({
          digestId: "d-stale",
          actorRole: "ingestion-worker",
          workerId: "w-1",
          articles: [
            {
              articleId: "a-fresh",
              title: "Fresh Story",
              sourceUrl: "https://electrek.co/fresh",
              publishedAt: "2026-12-30T12:00:00.000Z",
            },
            {
              articleId: "a-stale",
              title: "Old Story",
              sourceUrl: "https://electrek.co/old",
              publishedAt: "2026-12-29T12:44:59.000Z",
            },
          ],
        }),
      ).rejects.toMatchObject({ code: "STALE_ARTICLE" });

      await expect(
        service.evaluateAndSelectFreshDigest({
          digestId: "d-future",
          actorRole: "ingestion-worker",
          workerId: "w-1",
          articles: [
            {
              articleId: "a-future",
              title: "Future Story",
              sourceUrl: "https://electrek.co/future",
              publishedAt: "2026-12-30T13:30:00.000Z",
            },
          ],
        }),
      ).rejects.toMatchObject({ code: "FUTURE_TIMESTAMP" });

      expect(await ports.store.listSelectedArticles()).toHaveLength(0);
      expect(await ports.store.listSuppressionTelemetry()).toHaveLength(4);
    });
  });

  describe("Optimistic concurrency control, leases, and fencing tokens", () => {
    it("enforces exclusive leases and rejects concurrent lease acquisition while active", async () => {
      const { service, advanceMs } = buildService({ leaseTtlMs: 10_000 });
      const lease1 = await service.acquireDigestLease({
        digestId: "digest-lease-1",
        workerId: "worker-a",
        actorRole: "ingestion-worker",
      });
      expect(lease1.fencingToken).toBe(1);

      await expect(
        service.acquireDigestLease({
          digestId: "digest-lease-1",
          workerId: "worker-b",
          actorRole: "ingestion-worker",
        }),
      ).rejects.toMatchObject({ code: "LEASE_CONFLICT" });

      // Owner can renew lease
      advanceMs(5_000);
      const renewed = await service.renewDigestLease({
        digestId: "digest-lease-1",
        workerId: "worker-a",
        fencingToken: lease1.fencingToken,
      });
      expect(renewed.fencingToken).toBe(lease1.fencingToken);
      expect(Date.parse(renewed.expiresAt)).toBeGreaterThan(Date.parse(lease1.expiresAt));

      // Non-owner cannot renew
      await expect(
        service.renewDigestLease({
          digestId: "digest-lease-1",
          workerId: "worker-b",
          fencingToken: lease1.fencingToken,
        }),
      ).rejects.toMatchObject({ code: "LEASE_CONFLICT" });

      // Once expired, worker-b can acquire with a higher fencing token
      advanceMs(15_000);
      const lease2 = await service.acquireDigestLease({
        digestId: "digest-lease-1",
        workerId: "worker-b",
        actorRole: "ingestion-worker",
      });
      expect(lease2.fencingToken).toBeGreaterThan(lease1.fencingToken);

      const released = await service.releaseDigestLease({
        digestId: "digest-lease-1",
        workerId: "worker-b",
        fencingToken: lease2.fencingToken,
      });
      expect(released).toBe(true);

      const releasedAgain = await service.releaseDigestLease({
        digestId: "digest-lease-1",
        workerId: "worker-b",
        fencingToken: lease2.fencingToken,
      });
      expect(releasedAgain).toBe(false);
    });

    it("rejects stale expectedVersion and stale fencingToken without corrupting committed state", async () => {
      const { service, ports, advanceMs } = buildService({ leaseTtlMs: 5_000 });
      const v1 = await service.evaluateAndSelectFreshDigest({
        digestId: "digest-occ",
        actorRole: "ingestion-worker",
        workerId: "w1",
        articles: [
          {
            articleId: "art-v1",
            title: "V1 Story",
            sourceUrl: "https://electrek.co/v1",
            publishedAt: "2026-12-30T11:00:00.000Z",
          },
        ],
      });
      expect(v1.version).toBe(1);

      // Zombie worker obtains lease and stalls past TTL
      const zombieLease = await service.acquireDigestLease({
        digestId: "digest-occ",
        workerId: "zombie",
        actorRole: "ingestion-worker",
      });
      advanceMs(10_000);

      const v2 = await service.evaluateAndSelectFreshDigest({
        digestId: "digest-occ",
        actorRole: "ingestion-worker",
        workerId: "w2",
        expectedVersion: 1,
        articles: [
          {
            articleId: "art-v2",
            title: "V2 Story",
            sourceUrl: "https://electrek.co/v2",
            publishedAt: "2026-12-30T12:00:00.000Z",
          },
        ],
      });
      expect(v2.version).toBe(2);

      // Stale version fails closed
      await expect(
        service.evaluateAndSelectFreshDigest({
          digestId: "digest-occ",
          actorRole: "ingestion-worker",
          workerId: "w3",
          expectedVersion: 1,
          articles: [
            {
              articleId: "art-bad-ver",
              title: "Stale Version",
              sourceUrl: "https://electrek.co/bad-ver",
              publishedAt: "2026-12-30T12:10:00.000Z",
            },
          ],
        }),
      ).rejects.toMatchObject({ code: "VERSION_CONFLICT" });

      // Zombie worker with stale fencing token fails closed
      await expect(
        service.evaluateAndSelectFreshDigest({
          digestId: "digest-occ",
          actorRole: "ingestion-worker",
          workerId: "zombie",
          expectedVersion: 2,
          fencingToken: zombieLease.fencingToken,
          articles: [
            {
              articleId: "art-zombie",
              title: "Zombie Write",
              sourceUrl: "https://electrek.co/zombie",
              publishedAt: "2026-12-30T12:15:00.000Z",
            },
          ],
        }),
      ).rejects.toMatchObject({ code: "FENCING_TOKEN_STALE" });

      const committed = await ports.store.findDigestById("digest-occ");
      expect(committed?.version).toBe(2);
      expect(committed?.articleIds).toEqual(["art-v2"]);
    });

    it("retries transient VERSION_CONFLICT via updateDigestWithCasRetry and fails closed when exhausted", async () => {
      const { service } = buildService({ maxRetries: 2 });
      await service.evaluateAndSelectFreshDigest({
        digestId: "digest-cas",
        actorRole: "ingestion-worker",
        workerId: "init",
        articles: [
          {
            articleId: "base-1",
            title: "Base Article",
            sourceUrl: "https://electrek.co/base",
            publishedAt: "2026-12-30T10:00:00.000Z",
          },
        ],
      });

      let injectedConflict = false;
      const updated = await service.updateDigestWithCasRetry({
        digestId: "digest-cas",
        actorRole: "ingestion-worker",
        workerId: "cas-worker",
        correlationId: "cas-corr",
        buildArticles: async (current) => {
          if (!injectedConflict) {
            injectedConflict = true;
            // Concurrent writer slips in between read and commit
            await service.evaluateAndSelectFreshDigest({
              digestId: "digest-cas",
              actorRole: "ingestion-worker",
              workerId: "rival-worker",
              expectedVersion: current?.version,
              articles: [
                {
                  articleId: "rival-1",
                  title: "Rival Article",
                  sourceUrl: "https://electrek.co/rival",
                  publishedAt: "2026-12-30T11:30:00.000Z",
                },
              ],
            });
          }
          return [
            {
              articleId: "cas-final-1",
              title: "CAS Final Article",
              sourceUrl: "https://electrek.co/cas-final",
              publishedAt: "2026-12-30T12:15:00.000Z",
            },
          ];
        },
      });

      expect(updated.version).toBe(3);
      expect(updated.selectedArticleIds).toEqual(["cas-final-1"]);

      // Exhaust retries when rival always races
      await expect(
        service.updateDigestWithCasRetry({
          digestId: "digest-cas",
          actorRole: "ingestion-worker",
          workerId: "starved-worker",
          buildArticles: async (current) => {
            await service.evaluateAndSelectFreshDigest({
              digestId: "digest-cas",
              actorRole: "ingestion-worker",
              workerId: "always-rival",
              expectedVersion: current?.version,
              articles: [
                {
                  articleId: `rival-${(current?.version ?? 0) + 1}`,
                  title: "Perpetual Rival",
                  sourceUrl: "https://electrek.co/perpetual",
                  publishedAt: "2026-12-30T12:20:00.000Z",
                },
              ],
            });
            return [
              {
                articleId: "never-wins",
                title: "Never Wins",
                sourceUrl: "https://electrek.co/never",
                publishedAt: "2026-12-30T12:25:00.000Z",
              },
            ];
          },
        }),
      ).rejects.toMatchObject({ code: "CONCURRENCY_RETRIES_EXHAUSTED" });

      // Non-conflict error is rethrown immediately without retrying
      await expect(
        service.updateDigestWithCasRetry({
          digestId: "digest-cas",
          actorRole: "ingestion-worker",
          workerId: "stale-submitter",
          buildArticles: () => [
            {
              articleId: "too-old",
              title: "Stale Story",
              sourceUrl: "https://electrek.co/too-old",
              publishedAt: "2026-12-01T00:00:00.000Z",
            },
          ],
        }),
      ).rejects.toMatchObject({ code: "STALE_ARTICLE" });
    });
  });

  describe("Bounded parallel batch evaluation, partial filtering, and outbox retention", () => {
    it("enforces maxInFlight bulkhead and isolates per-digest failures in evaluateBatchConcurrently", async () => {
      const { service, ports } = buildService({ maxInFlight: 2 });
      const batch = await service.evaluateBatchConcurrently([
        {
          digestId: "b-1",
          actorRole: "ingestion-worker",
          workerId: "w-1",
          articles: [
            {
              articleId: "b1-a",
              title: "Fresh 1",
              sourceUrl: "https://electrek.co/b1",
              publishedAt: "2026-12-30T12:00:00.000Z",
            },
          ],
        },
        {
          digestId: "b-2",
          actorRole: "ingestion-worker",
          workerId: "w-2",
          articles: [
            {
              articleId: "b2-stale",
              title: "Stale 2",
              sourceUrl: "https://electrek.co/b2",
              publishedAt: "2026-12-10T00:00:00.000Z",
            },
          ],
        },
        {
          digestId: "b-3",
          actorRole: "ingestion-worker",
          workerId: "w-3",
          articles: [
            {
              articleId: "b3-a",
              title: "Fresh 3",
              sourceUrl: "https://electrek.co/b3",
              publishedAt: "2026-12-30T12:10:00.000Z",
            },
          ],
        },
      ]);

      expect(batch.peakInFlight).toBeLessThanOrEqual(2);
      expect(batch.succeededCount).toBe(2);
      expect(batch.failedCount).toBe(1);
      expect(await ports.store.listSelectedArticles()).toHaveLength(2);
      expect(await ports.store.listSuppressionTelemetry()).toHaveLength(1);

      const emptyBatch = await service.evaluateBatchConcurrently([]);
      expect(emptyBatch).toEqual({
        outcomes: [],
        succeededCount: 0,
        failedCount: 0,
        peakInFlight: 0,
      });
    });

    it("supports non-throwing fresh filtering with concurrency and bounded outbox retention", async () => {
      const { service, ports } = buildService({ maxOutboxEvents: 3 });
      const filtered = await service.filterFreshArticlesWithConcurrency({
        digestId: "digest-filter",
        actorRole: "editorial-reviewer",
        workerId: "filter-worker",
        correlationId: "filter-corr",
        articles: [
          {
            articleId: "f-ok",
            title: "Fresh Filtered Story",
            sourceUrl: "https://electrek.co/f-ok",
            publishedAt: "2026-12-30T11:45:00.000Z",
          },
          {
            articleId: "f-stale",
            title: "Stale Filtered Story",
            sourceUrl: "https://electrek.co/f-stale",
            publishedAt: "2026-12-20T00:00:00.000Z",
          },
        ],
      });

      expect(filtered.fresh).toHaveLength(1);
      expect(filtered.fresh[0].articleId).toBe("f-ok");
      expect(filtered.suppressed).toHaveLength(1);
      expect(filtered.suppressed[0].reason).toBe("STALE_ARTICLE");
      expect(filtered.version).toBe(1);
      expect(ports.outboxEvents().length).toBeLessThanOrEqual(3);
    });

    it("rolls back atomic store state if outbox append fails mid-commit", async () => {
      const ports = createInMemoryFreshnessSlaConcurrencyPorts({
        failOutboxOnTypes: ["den.news.freshness_sla.concurrent_selected.v1"],
      });
      const service = new EvNewsFeedFreshnessSlaConcurrencyGuardService(ports.store, ports.outbox, {
        now: () => new Date("2026-12-30T12:45:00.000Z"),
      });

      await expect(
        service.evaluateAndSelectFreshDigest({
          digestId: "digest-rollback",
          actorRole: "ingestion-worker",
          workerId: "w-rb",
          articles: [
            {
              articleId: "rb-1",
              title: "Should Roll Back",
              sourceUrl: "https://electrek.co/rb",
              publishedAt: "2026-12-30T12:00:00.000Z",
            },
          ],
        }),
      ).rejects.toThrow("Simulated outbox failure");

      expect(await ports.store.listSelectedArticles()).toHaveLength(0);
      expect(await ports.store.findDigestById("digest-rollback")).toBeNull();
      expect(await ports.store.getLease("digest-rollback")).toBeNull();
    });
  });
});
