import { describe, expect, it } from "vitest";
import {
  EvNewsSourceDedupRecoveryGuardService,
  SourceDedupRecoveryError,
  TransientDownstreamError,
  canonicalizeEvSourceUrl,
  createInMemorySourceDedupRecoveryPorts,
  loadSourceDedupRecoveryConfigFromEnv,
} from "../src/services/dedupEngine/sourceDedupRecoveryGuard.js";

function createTestHarness(overrides: {
  verifiedDomains?: string[];
  allowHttp?: boolean;
  maxRetryAttempts?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  circuitFailureThreshold?: number;
  circuitCooldownMs?: number;
  startIso?: string;
} = {}) {
  const ports = createInMemorySourceDedupRecoveryPorts();
  const delays: number[] = [];
  let nowMs = Date.parse(overrides.startIso ?? "2026-12-30T18:00:00.000Z");

  const service = new EvNewsSourceDedupRecoveryGuardService(ports.store, ports.outbox, {
    verifiedDomains: overrides.verifiedDomains ?? ["electrek.co", "insideevs.com", "cleantechnica.com"],
    allowHttp: overrides.allowHttp ?? false,
    maxRetryAttempts: overrides.maxRetryAttempts ?? 2,
    baseBackoffMs: overrides.baseBackoffMs ?? 20,
    maxBackoffMs: overrides.maxBackoffMs ?? 100,
    circuitFailureThreshold: overrides.circuitFailureThreshold ?? 2,
    circuitCooldownMs: overrides.circuitCooldownMs ?? 5_000,
    now: () => new Date(nowMs),
    sleep: async (ms: number) => {
      delays.push(ms);
      nowMs += ms;
    },
  });

  return {
    ports,
    service,
    delays,
    advanceTimeMs: (ms: number) => {
      nowMs += ms;
    },
  };
}

describe("DEN-199 EV news source dedup & citation guardrail recovery", () => {
  describe("canonicalizeEvSourceUrl", () => {
    it("strips tracking parameters, fragments, trailing slashes, and sorts remaining query params", () => {
      const first = canonicalizeEvSourceUrl(
        "HTTPS://Electrek.CO/2026/12/30/ev-charging/?utm_source=x&fbclid=abc&z=9&a=1#top",
        { allowHttp: false },
      );
      const second = canonicalizeEvSourceUrl(
        "https://electrek.co/2026/12/30/ev-charging?a=1&z=9&gclid=xyz&ref=home",
        { allowHttp: false },
      );

      expect(first.canonicalUrl).toBe("https://electrek.co/2026/12/30/ev-charging?a=1&z=9");
      expect(first.canonicalUrl).toBe(second.canonicalUrl);
      expect(first.fingerprint).toBe(second.fingerprint);
      expect(first.fingerprint).toMatch(/^[a-f0-9]{64}$/);
      expect(first.host).toBe("electrek.co");
    });

    it("rejects non-HTTPS URLs when allowHttp is false, embedded credentials, localhost, and private IPs", () => {
      expect(() =>
        canonicalizeEvSourceUrl("http://electrek.co/story", { allowHttp: false }),
      ).toThrowError(SourceDedupRecoveryError);

      expect(() =>
        canonicalizeEvSourceUrl(`https://operator:redacted${"@"}electrek.co/story`, { allowHttp: false }),
      ).toThrowError(SourceDedupRecoveryError);

      expect(() =>
        canonicalizeEvSourceUrl("https://localhost/story", { allowHttp: false }),
      ).toThrowError(SourceDedupRecoveryError);

      expect(() =>
        canonicalizeEvSourceUrl("https://192.168.1.10/story", { allowHttp: false }),
      ).toThrowError(SourceDedupRecoveryError);

      expect(() =>
        canonicalizeEvSourceUrl("ftp://electrek.co/story", { allowHttp: true }),
      ).toThrowError(SourceDedupRecoveryError);

      expect(() =>
        canonicalizeEvSourceUrl("not-a-valid-url", { allowHttp: false }),
      ).toThrowError(SourceDedupRecoveryError);

      const allowedHttp = canonicalizeEvSourceUrl("http://electrek.co:8080/a//b/?k=2&k=1", { allowHttp: true });
      expect(allowedHttp.canonicalUrl).toBe("http://electrek.co:8080/a/b?k=1&k=2");
    });
  });

  describe("input validation, deduplication, and citation quarantine", () => {
    it("admits a valid submission atomically with subdomain citation matching and audit/outbox records", async () => {
      const { ports, service } = createTestHarness();

      const result = await service.processSubmissionWithRecovery({
        idempotencyKey: "req-valid-1",
        articleId: "art-1",
        title: "Solid-State Battery Pilot Line Enters Validation",
        sourceUrl: "https://news.electrek.co/2026/12/30/solid-state/?utm_medium=feed",
        citations: ["https://cdn.insideevs.com/specs/solid-state-pilot"],
        actorRole: "ingestion-worker",
      });

      expect(result.status).toBe("ADMITTED");
      expect(result.canonicalUrl).toBe("https://news.electrek.co/2026/12/30/solid-state");
      expect(result.verifiedCitationCount).toBe(1);
      expect(result.recoveryAttempts).toBe(0);
      expect(result.idempotentReplay).toBe(false);

      expect(await ports.store.listAdmittedSources()).toHaveLength(1);
      expect(await ports.store.listAuditRecords()).toHaveLength(1);
      expect(ports.outboxEvents()).toHaveLength(1);
      expect(ports.outboxEvents()[0].type).toBe("den.news.source.dedup_recovered.v1");
    });

    it("fails closed on malformed payloads and script injection with zero state corruption", async () => {
      const { ports, service } = createTestHarness();

      await expect(service.processSubmissionWithRecovery(null)).rejects.toMatchObject({
        code: "MALFORMED_REQUEST",
      });

      await expect(
        service.processSubmissionWithRecovery({
          idempotencyKey: "",
          articleId: "art-empty-key",
          title: "Valid Title",
          sourceUrl: "https://electrek.co/2026/12/30/empty-key",
          citations: ["https://insideevs.com/ref"],
          actorRole: "ingestion-worker",
        }),
      ).rejects.toMatchObject({
        code: "MALFORMED_REQUEST",
      });

      await expect(
        service.processSubmissionWithRecovery({
          idempotencyKey: "req-xss",
          articleId: "art-xss",
          title: "<script>alert(1)</script> Battery News",
          sourceUrl: "https://electrek.co/2026/12/30/xss",
          citations: ["https://insideevs.com/ref"],
          actorRole: "ingestion-worker",
        }),
      ).rejects.toMatchObject({
        code: "INVALID_TITLE",
      });

      await expect(
        service.processSubmissionWithRecovery({
          idempotencyKey: "req-no-citations",
          articleId: "art-no-cit",
          title: "Missing Citations Story",
          sourceUrl: "https://electrek.co/2026/12/30/no-cit",
          citations: [],
          actorRole: "ingestion-worker",
        }),
      ).rejects.toMatchObject({
        code: "MISSING_CITATIONS",
      });

      expect(await ports.store.listAdmittedSources()).toHaveLength(0);
      expect(ports.outboxEvents()).toHaveLength(0);
    });

    it("quarantines duplicate canonical URLs and unverified source or citation domains", async () => {
      const { ports, service } = createTestHarness();

      await service.processSubmissionWithRecovery({
        idempotencyKey: "req-seed",
        articleId: "art-seed",
        title: "Original EV Charging Report",
        sourceUrl: "https://electrek.co/2026/12/30/report",
        citations: ["https://insideevs.com/ref-1"],
        actorRole: "ingestion-worker",
      });

      await expect(
        service.processSubmissionWithRecovery({
          idempotencyKey: "req-dup",
          articleId: "art-dup",
          title: "Duplicate EV Charging Report",
          sourceUrl: "https://electrek.co/2026/12/30/report/?utm_source=mirror#dup",
          citations: ["https://insideevs.com/ref-1"],
          actorRole: "ingestion-worker",
        }),
      ).rejects.toMatchObject({ code: "DUPLICATE_SOURCE_URL" });

      await expect(
        service.processSubmissionWithRecovery({
          idempotencyKey: "req-unverified-src",
          articleId: "art-unverified-src",
          title: "Unverified Rumor Blog Story",
          sourceUrl: "https://untrusted-rumor.example/ev-leak",
          citations: ["https://insideevs.com/ref-1"],
          actorRole: "ingestion-worker",
        }),
      ).rejects.toMatchObject({ code: "UNVERIFIED_SOURCE_DOMAIN" });

      await expect(
        service.processSubmissionWithRecovery({
          idempotencyKey: "req-unverified-cit",
          articleId: "art-unverified-cit",
          title: "Story With Unverified Citation",
          sourceUrl: "https://electrek.co/2026/12/30/unverified-cit",
          citations: ["https://sketchy-mirror.example/citation"],
          actorRole: "ingestion-worker",
        }),
      ).rejects.toMatchObject({ code: "UNVERIFIED_CITATION_DOMAIN" });

      expect(await ports.store.listAdmittedSources()).toHaveLength(1);
      const quarantined = await ports.store.listQuarantinedSources();
      expect(quarantined.map((q) => q.reasonCode)).toEqual([
        "DUPLICATE_SOURCE_URL",
        "UNVERIFIED_SOURCE_DOMAIN",
        "UNVERIFIED_CITATION_DOMAIN",
      ]);
      expect(
        ports.outboxEvents().filter((e) => e.type === "den.news.source.quarantined.v1"),
      ).toHaveLength(3);
    });
  });

  describe("transient failure recovery, idempotency, rollback, and circuit breaker", () => {
    it("recovers from transient store lookup, store commit, and outbox failures with exponential backoff", async () => {
      const { ports, service, delays } = createTestHarness({
        maxRetryAttempts: 3,
        baseBackoffMs: 10,
        maxBackoffMs: 50,
      });

      ports.injectTransientStoreLookupFailures(1, "ETIMEDOUT: primary read timeout");
      ports.injectTransientStoreCommitFailures(2, "ECONNRESET: write conflict");
      ports.injectTransientOutboxFailures(1, "OUTBOX_UNAVAILABLE: temporary disconnect");

      const result = await service.processSubmissionWithRecovery({
        idempotencyKey: "req-recover-all",
        articleId: "art-recover-all",
        title: "Grid-Scale Megapack Deployment Reaches Milestone",
        sourceUrl: "https://cleantechnica.com/2026/12/30/megapack-milestone",
        citations: ["https://electrek.co/2026/12/30/megapack-ref"],
        actorRole: "ingestion-worker",
      });

      expect(result.status).toBe("ADMITTED");
      expect(result.recoveryAttempts).toBe(4);
      expect(delays).toEqual([10, 10, 20, 10]);
      expect(await ports.store.listAdmittedSources()).toHaveLength(1);
      expect(ports.outboxEvents()).toHaveLength(1);
    });

    it("replays idempotent submissions without duplicate writes or duplicate outbox events", async () => {
      const { ports, service } = createTestHarness();
      const payload = {
        idempotencyKey: "req-idem-42",
        articleId: "art-idem-42",
        title: "NACS Adapter Rollout Completes Phase Two",
        sourceUrl: "https://insideevs.com/news/nacs-phase-two",
        citations: ["https://electrek.co/2026/12/30/nacs-confirm"],
        actorRole: "ingestion-worker",
      };

      const first = await service.processSubmissionWithRecovery(payload);
      const second = await service.processSubmissionWithRecovery(payload);

      expect(first.idempotentReplay).toBe(false);
      expect(second.idempotentReplay).toBe(true);
      expect(second.canonicalFingerprint).toBe(first.canonicalFingerprint);
      expect(await ports.store.listAdmittedSources()).toHaveLength(1);
      expect(ports.outboxEvents()).toHaveLength(1);
    });

    it("rolls back staged admission when outbox recovery exhausts retries and fails closed without retrying non-transient errors", async () => {
      const { ports, service, delays } = createTestHarness({
        maxRetryAttempts: 2,
        baseBackoffMs: 15,
        circuitFailureThreshold: 3,
      });

      ports.injectTransientOutboxFailures(5, "OUTBOX_UNAVAILABLE: persistent outage");

      await expect(
        service.processSubmissionWithRecovery({
          idempotencyKey: "req-outbox-exhaust",
          articleId: "art-outbox-exhaust",
          title: "Outbox Exhaustion Rollback Verification",
          sourceUrl: "https://electrek.co/2026/12/30/outbox-exhaust",
          citations: ["https://insideevs.com/news/outbox-ref"],
          actorRole: "ingestion-worker",
        }),
      ).rejects.toMatchObject({
        code: "RECOVERY_EXHAUSTED",
      });

      expect(delays).toEqual([15, 30]);
      expect(await ports.store.listAdmittedSources()).toHaveLength(0);
      expect(ports.outboxEvents()).toHaveLength(0);
      expect((await ports.store.listAuditRecords()).some((a) => a.outcome === "RECOVERY_FAILED")).toBe(true);

      // Permanent (non-retryable) downstream error must not burn retries
      const delaysBeforePermanent = delays.length;
      ports.injectPermanentStoreCommitFailure("SCHEMA_CONSTRAINT_VIOLATION");

      await expect(
        service.processSubmissionWithRecovery({
          idempotencyKey: "req-perm-fail",
          articleId: "art-perm-fail",
          title: "Permanent Downstream Error Case",
          sourceUrl: "https://electrek.co/2026/12/30/perm-fail",
          citations: ["https://insideevs.com/news/perm-ref"],
          actorRole: "ingestion-worker",
        }),
      ).rejects.toMatchObject({
        code: "DOWNSTREAM_FAILURE",
      });

      expect(delays.length).toBe(delaysBeforePermanent);
      expect(await ports.store.listAdmittedSources()).toHaveLength(0);
    });

    it("opens the circuit breaker on repeated exhausted failures and recovers via half-open after cooldown", async () => {
      const { ports, service, advanceTimeMs } = createTestHarness({
        maxRetryAttempts: 1,
        baseBackoffMs: 10,
        circuitFailureThreshold: 2,
        circuitCooldownMs: 5_000,
      });

      ports.injectTransientStoreCommitFailures(10, "ETIMEDOUT: store unreachable");

      for (let idx = 1; idx <= 2; idx += 1) {
        await expect(
          service.processSubmissionWithRecovery({
            idempotencyKey: `req-cb-${idx}`,
            articleId: `art-cb-${idx}`,
            title: `Circuit Breaker Probe Failure ${idx}`,
            sourceUrl: `https://electrek.co/2026/12/30/cb-${idx}`,
            citations: ["https://insideevs.com/news/cb-ref"],
            actorRole: "ingestion-worker",
          }),
        ).rejects.toMatchObject({ code: "RECOVERY_EXHAUSTED" });
      }

      expect(service.getCircuitState().state).toBe("OPEN");

      await expect(
        service.processSubmissionWithRecovery({
          idempotencyKey: "req-cb-fast-fail",
          articleId: "art-cb-fast-fail",
          title: "Should Fast Fail While Circuit Open",
          sourceUrl: "https://electrek.co/2026/12/30/cb-fast-fail",
          citations: ["https://insideevs.com/news/cb-ref"],
          actorRole: "ingestion-worker",
        }),
      ).rejects.toMatchObject({ code: "CIRCUIT_OPEN" });

      // Clear injected failures and advance past cooldown -> half-open probe succeeds and closes breaker
      ports.clearInjectedFailures();
      advanceTimeMs(5_500);

      const recovered = await service.processSubmissionWithRecovery({
        idempotencyKey: "req-cb-recover",
        articleId: "art-cb-recover",
        title: "Half-Open Probe Succeeds After Cooldown",
        sourceUrl: "https://electrek.co/2026/12/30/cb-recover",
        citations: ["https://insideevs.com/news/cb-ref"],
        actorRole: "ingestion-worker",
      });

      expect(recovered.status).toBe("ADMITTED");
      expect(service.getCircuitState().state).toBe("CLOSED");
      expect(service.getCircuitState().consecutiveFailures).toBe(0);
    });

    it("trips circuit on lookup exhaustion, uses default clock/sleep, and deduplicates outbox events by idempotency key", async () => {
      const ports = createInMemorySourceDedupRecoveryPorts();
      const service = new EvNewsSourceDedupRecoveryGuardService(ports.store, ports.outbox, {
        maxRetryAttempts: 1,
        baseBackoffMs: 1,
        maxBackoffMs: 5,
        circuitFailureThreshold: 1,
        circuitCooldownMs: 100,
      });

      ports.injectTransientStoreLookupFailures(5);
      await expect(
        service.processSubmissionWithRecovery({
          idempotencyKey: "req-lookup-exhaust",
          articleId: "art-lookup-exhaust",
          title: "Lookup Exhaustion Opens Circuit",
          sourceUrl: "https://electrek.co/2026/12/30/lookup-exhaust",
          citations: ["https://insideevs.com/news/lookup-ref"],
          actorRole: "ingestion-worker",
        }),
      ).rejects.toMatchObject({ code: "RECOVERY_EXHAUSTED" });
      expect(service.getCircuitState().state).toBe("OPEN");

      // Direct outbox idempotency deduplication check
      const evt = {
        eventId: "evt-dedup-1",
        idempotencyKey: "same-outbox-key",
        type: "den.news.source.dedup_recovered.v1" as const,
        aggregateId: "art-1",
        occurredAt: new Date().toISOString(),
        payload: {},
      };
      await ports.outbox.appendEvent(evt);
      await ports.outbox.appendEvent(evt);
      expect(ports.outboxEvents()).toHaveLength(1);
    });
  });

  describe("Twelve-Factor environment configuration loader", () => {
    it("loads bounded recovery configuration from environment variables with safe defaults", () => {
      const defaults = loadSourceDedupRecoveryConfigFromEnv({
        DEN_DEDUP_RECOVERY_MAX_RETRIES: "not-a-number",
      });
      expect(defaults.allowHttp).toBe(false);
      expect(defaults.maxRetryAttempts).toBe(3);
      expect(defaults.baseBackoffMs).toBe(50);
      expect(defaults.maxBackoffMs).toBe(1_000);
      expect(defaults.circuitFailureThreshold).toBe(3);
      expect(defaults.circuitCooldownMs).toBe(30_000);
      expect(defaults.verifiedDomains.length).toBeGreaterThan(0);

      const custom = loadSourceDedupRecoveryConfigFromEnv({
        DEN_DEDUP_RECOVERY_VERIFIED_DOMAINS: "Electrek.co, insideevs.com , cleantechnica.com",
        DEN_DEDUP_RECOVERY_ALLOW_HTTP: "true",
        DEN_DEDUP_RECOVERY_MAX_RETRIES: "5",
        DEN_DEDUP_RECOVERY_BASE_BACKOFF_MS: "25",
        DEN_DEDUP_RECOVERY_MAX_BACKOFF_MS: "500",
        DEN_DEDUP_RECOVERY_CIRCUIT_FAILURE_THRESHOLD: "4",
        DEN_DEDUP_RECOVERY_CIRCUIT_COOLDOWN_MS: "15000",
      });
      expect(custom.verifiedDomains).toEqual(["electrek.co", "insideevs.com", "cleantechnica.com"]);
      expect(custom.allowHttp).toBe(true);
      expect(custom.maxRetryAttempts).toBe(5);
      expect(custom.baseBackoffMs).toBe(25);
      expect(custom.maxBackoffMs).toBe(500);
      expect(custom.circuitFailureThreshold).toBe(4);
      expect(custom.circuitCooldownMs).toBe(15_000);
    });

    it("constructs TransientDownstreamError with retryable flag", () => {
      const err = new TransientDownstreamError("ECONNRESET", "STORE_COMMIT");
      expect(err.retryable).toBe(true);
      expect(err.stage).toBe("STORE_COMMIT");
    });
  });
});
