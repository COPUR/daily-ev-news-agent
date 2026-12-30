import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  EvNewsSourceDedupIdempotencyGuardService,
  SOURCE_DEDUP_IDEMPOTENCY_DEFAULTS,
  SourceDedupIdempotencyError,
  canonicalizeIdempotentSourceUrl,
  computeDigestPayloadHash,
  createInMemorySourceDedupIdempotencyPorts,
  parseIdempotencyGuardConfig,
} from "../src/services/dedupEngine/sourceDedupIdempotencyGuard.js";

describe("DEN-179 EV news source deduplication & guardrail citation check: idempotency", () => {
  it("canonicalizes source URLs deterministically and parses Twelve-Factor config safely", () => {
    expect(
      canonicalizeIdempotentSourceUrl("HTTPS://Electrek.CO./2026/12/ev-story/?b=2&utm_source=x&fbclid=1&a=1#top"),
    ).toBe("https://electrek.co/2026/12/ev-story?a=1&b=2");
    expect(() => canonicalizeIdempotentSourceUrl("https://user:pass@ev-news.example.com/story")).toThrow(
      SourceDedupIdempotencyError,
    );
    expect(() => canonicalizeIdempotentSourceUrl("javascript:alert(1)")).toThrow(
      SourceDedupIdempotencyError,
    );
    expect(() => canonicalizeIdempotentSourceUrl("not-a-url")).toThrow(SourceDedupIdempotencyError);

    expect(parseIdempotencyGuardConfig({}, {})).toEqual({
      verifiedDomains: [],
      allowHttp: false,
      idempotencyTtlSeconds: SOURCE_DEDUP_IDEMPOTENCY_DEFAULTS.idempotencyTtlSeconds,
    });
    expect(
      parseIdempotencyGuardConfig(
        {},
        {
          DEN_VERIFIED_SOURCE_DOMAINS_CSV: " Electrek.co. , insideevs.com ",
          DEN_DEDUP_ALLOW_HTTP: "true",
          DEN_DEDUP_IDEMPOTENCY_TTL_SECONDS: "3600",
        },
      ),
    ).toEqual({
      verifiedDomains: ["electrek.co", "insideevs.com"],
      allowHttp: true,
      idempotencyTtlSeconds: 3600,
    });
    // Blank or invalid TTL falls back safely to default
    expect(
      parseIdempotencyGuardConfig({}, { DEN_DEDUP_IDEMPOTENCY_TTL_SECONDS: "  " }).idempotencyTtlSeconds,
    ).toBe(86400);

    const h1 = computeDigestPayloadHash("d1", ["https://electrek.co/a", "https://insideevs.com/b"]);
    const h2 = computeDigestPayloadHash("d1", ["https://electrek.co/a", "https://insideevs.com/b"]);
    const h3 = computeDigestPayloadHash("d1", ["https://electrek.co/a", "https://insideevs.com/c"]);
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);
  });

  it("replays identical requests idempotently without duplicating published URLs or outbox events, and rejects conflicting payload reuse", async () => {
    const ports = createInMemorySourceDedupIdempotencyPorts();
    let nowMs = Date.parse("2026-12-30T10:00:00.000Z");
    const service = new EvNewsSourceDedupIdempotencyGuardService(ports.store, ports.outbox, {
      verifiedDomains: ["electrek.co", "insideevs.com"],
      idempotencyTtlSeconds: 300,
      now: () => new Date(nowMs),
    });

    const first = await service.publishDigestIdempotently({
      idempotencyKey: "  Idem-Key-001  ",
      digestId: "digest-179-1",
      articles: [
        { articleId: "a1", title: "Story 1", sourceUrl: "https://electrek.co/2026/s1?z=2&a=1&utm_source=x" },
        { articleId: "a2", title: "Story 2", sourceUrl: "https://sub.insideevs.com/news/s2/" },
      ],
    });
    expect(first.replayed).toBe(false);
    expect(first.publishedCount).toBe(2);
    expect(first.canonicalUrls).toEqual([
      "https://electrek.co/2026/s1?a=1&z=2",
      "https://sub.insideevs.com/news/s2",
    ]);

    // Replay within TTL with different tracking params and key casing -> exact cached replay, zero side effects
    nowMs += 60_000;
    const replay = await service.publishDigestIdempotently({
      idempotencyKey: "idem-key-001",
      digestId: "digest-179-1",
      articles: [
        { articleId: "a1", title: "Story 1", sourceUrl: "https://electrek.co./2026/s1?a=1&z=2&fbclid=99" },
        { articleId: "a2", title: "Story 2", sourceUrl: "https://sub.insideevs.com/news/s2" },
      ],
    });
    expect(replay.replayed).toBe(true);
    expect(replay.payloadHash).toBe(first.payloadHash);
    expect(replay.canonicalUrls).toEqual(first.canonicalUrls);
    expect(await ports.store.listPublishedUrls()).toHaveLength(2);
    expect(ports.outboxEvents().filter((e) => e.type === "den.news.digest.verified.v1")).toHaveLength(1);

    // Same idempotencyKey with different payload within TTL -> IDEMPOTENCY_KEY_CONFLICT fail-closed
    await expect(
      service.publishDigestIdempotently({
        idempotencyKey: "idem-key-001",
        digestId: "digest-179-1",
        articles: [
          { articleId: "a3", title: "Different", sourceUrl: "https://electrek.co/2026/different" },
        ],
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_CONFLICT" });
    expect(await ports.store.listPublishedUrls()).toHaveLength(2);

    // After TTL expiry, expired key is purged and a fresh request with new URL succeeds
    nowMs += 300_000;
    const afterExpiry = await service.publishDigestIdempotently({
      idempotencyKey: "idem-key-001",
      digestId: "digest-179-2",
      articles: [
        { articleId: "a4", title: "Fresh After Expiry", sourceUrl: "https://electrek.co/2026/s4" },
      ],
    });
    expect(afterExpiry.replayed).toBe(false);
    expect(await ports.store.listPublishedUrls()).toHaveLength(3);
  });

  it("fails closed on missing keys, blank articleId, in-batch/stored duplicates, HTTP policy, and extended SSRF hosts with zero state corruption", async () => {
    const ports = createInMemorySourceDedupIdempotencyPorts();
    const service = new EvNewsSourceDedupIdempotencyGuardService(ports.store, ports.outbox, {
      verifiedDomains: [],
    });

    await expect(
      service.publishDigestIdempotently({
        idempotencyKey: "  ",
        digestId: "d1",
        articles: [{ articleId: "a1", title: "T", sourceUrl: "https://electrek.co/1" }],
      }),
    ).rejects.toMatchObject({ code: "MISSING_IDEMPOTENCY_KEY" });

    await expect(
      service.publishDigestIdempotently({
        idempotencyKey: "k-empty",
        digestId: "  ",
        articles: [],
      }),
    ).rejects.toMatchObject({ code: "EMPTY_DIGEST" });

    await expect(
      service.publishDigestIdempotently({
        idempotencyKey: "k-blank-art",
        digestId: "d-blank-art",
        articles: [{ articleId: "   ", title: "No ID", sourceUrl: "https://electrek.co/1" }],
      }),
    ).rejects.toMatchObject({ code: "MALFORMED_SOURCE_URL" });

    await expect(
      service.publishDigestIdempotently({
        idempotencyKey: "k-http-denied",
        digestId: "d-http-denied",
        articles: [{ articleId: "a-http", title: "HTTP", sourceUrl: "http://electrek.co/1" }],
      }),
    ).rejects.toMatchObject({ code: "UNVERIFIED_SOURCE_URL" });

    const ssrfUrls = [
      "https://127.0.0.1/secret",
      "https://localhost./secret",
      "https://sub.localhost/secret",
      "https://0.0.0.0/secret",
      "https://100.64.0.1/secret",
      "https://[::]/secret",
      "https://[fe80::1]/secret",
      "https://[fc00::1]/secret",
      "https://[::ffff:127.0.0.1]/secret",
      "https://service.internal/secret",
      "https://printer.local/secret",
    ];
    for (const [idx, url] of ssrfUrls.entries()) {
      await expect(
        service.publishDigestIdempotently({
          idempotencyKey: `k-ssrf-${idx}`,
          digestId: `d-ssrf-${idx}`,
          articles: [{ articleId: `ssrf-${idx}`, title: "SSRF", sourceUrl: url }],
        }),
      ).rejects.toMatchObject({ code: "UNVERIFIED_SOURCE_URL" });
    }

    // In-batch duplicate quarantined atomically
    await expect(
      service.publishDigestIdempotently({
        idempotencyKey: "k-dup-batch",
        digestId: "d-dup-batch",
        articles: [
          { articleId: "a1", title: "One", sourceUrl: "https://electrek.co/dup?b=2&a=1" },
          { articleId: "a2", title: "Two", sourceUrl: "https://electrek.co./dup/?a=1&b=2&utm_campaign=x" },
        ],
      }),
    ).rejects.toMatchObject({ code: "DUPLICATE_SOURCE_URL" });
    expect(await ports.store.listPublishedUrls()).toHaveLength(0);

    // Publish once, then new idempotency key with already-published URL fails closed
    await service.publishDigestIdempotently({
      idempotencyKey: "k-first",
      digestId: "d-first",
      articles: [{ articleId: "a1", title: "First", sourceUrl: "https://electrek.co/unique-1" }],
    });
    await expect(
      service.publishDigestIdempotently({
        idempotencyKey: "k-second-dup",
        digestId: "d-second",
        articles: [
          { articleId: "a2", title: "Fresh", sourceUrl: "https://electrek.co/unique-2" },
          { articleId: "a3", title: "Dup", sourceUrl: "https://electrek.co/unique-1/" },
        ],
      }),
    ).rejects.toMatchObject({ code: "DUPLICATE_SOURCE_URL" });
    expect(await ports.store.listPublishedUrls()).toEqual(["https://electrek.co/unique-1"]);
  });

  it("documents DEN_DEDUP_IDEMPOTENCY_TTL_SECONDS, DEN_VERIFIED_SOURCE_DOMAINS_CSV, and DEN_DEDUP_ALLOW_HTTP in nodejs/.env.example (12-Factor Factor III)", () => {
    const envExamplePath = path.resolve(process.cwd(), ".env.example");
    const envExample = fs.readFileSync(envExamplePath, "utf8");
    expect(envExample).toMatch(/^DEN_DEDUP_IDEMPOTENCY_TTL_SECONDS=86400$/m);
    expect(envExample).toMatch(/^DEN_VERIFIED_SOURCE_DOMAINS_CSV=$/m);
    expect(envExample).toMatch(/^DEN_DEDUP_ALLOW_HTTP=false$/m);
  });
});
