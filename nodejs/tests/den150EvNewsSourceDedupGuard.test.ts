import { describe, expect, it } from "vitest";
import {
  EvNewsSourceDedupGuardService,
  SourceDedupGuardError,
  canonicalizeSourceUrl,
  createInMemorySourceDedupGuardPorts,
  parseVerifiedDomains,
} from "../src/services/dedupEngine/sourceDedupGuard.js";

describe("DEN-150 EV news source deduplication and guardrail citation check", () => {
  it("canonicalizes source URLs and parses Twelve-Factor verified domain allowlists", () => {
    expect(
      canonicalizeSourceUrl("HTTPS://Electrek.CO/2026/12/ev-story/?utm_source=x&fbclid=123&ref=1#top"),
    ).toBe("https://electrek.co/2026/12/ev-story?ref=1");
    expect(canonicalizeSourceUrl("https://electrek.co:8443/news/")).toBe("https://electrek.co:8443/news");
    expect(() => canonicalizeSourceUrl("ftp://electrek.co/file")).toThrow(SourceDedupGuardError);
    expect(parseVerifiedDomains(undefined, { DEN_VERIFIED_SOURCE_DOMAINS_CSV: "electrek.co, insideevs.com" })).toEqual([
      "electrek.co",
      "insideevs.com",
    ]);
    expect(parseVerifiedDomains(undefined, {})).toEqual([]);
  });

  it("publishes unique verified articles atomically and records audit + outbox event", async () => {
    const ports = createInMemorySourceDedupGuardPorts();
    const service = new EvNewsSourceDedupGuardService(ports.store, ports.outbox, {
      verifiedDomains: ["electrek.co", "insideevs.com"],
      now: () => new Date("2026-12-30T00:00:00.000Z"),
    });

    const result = await service.publishVerifiedDigest({
      digestId: "den150-digest-001",
      articles: [
        { articleId: "a1", title: "Battery Breakthrough", sourceUrl: "https://electrek.co/2026/battery/?utm_medium=rss" },
        { articleId: "a2", title: "Charging Network", sourceUrl: "https://sub.insideevs.com/news/charging/" },
      ],
    });

    expect(result.publishedCount).toBe(2);
    expect(result.canonicalUrls).toEqual([
      "https://electrek.co/2026/battery",
      "https://sub.insideevs.com/news/charging",
    ]);
    expect(await ports.store.listPublishedUrls()).toHaveLength(2);
    expect((await ports.store.listAuditRecords())[0].outcome).toBe("PUBLISHED");
    expect(ports.outboxEvents().map((e) => e.type)).toEqual(["den.news.digest.verified.v1"]);
  });

  it("fails closed and quarantines duplicate URLs (in-batch and previously published) with zero state corruption", async () => {
    const ports = createInMemorySourceDedupGuardPorts();
    const service = new EvNewsSourceDedupGuardService(ports.store, ports.outbox, {
      verifiedDomains: ["electrek.co"],
    });

    await expect(
      service.publishVerifiedDigest({
        digestId: "digest-dup-batch",
        articles: [
          { articleId: "a1", title: "Story 1", sourceUrl: "https://electrek.co/news/one?utm_source=a" },
          { articleId: "a2", title: "Story 1 Dup", sourceUrl: "https://electrek.co/news/one?utm_source=b" },
        ],
      }),
    ).rejects.toMatchObject({ code: "DUPLICATE_SOURCE_URL" });
    expect(await ports.store.listPublishedUrls()).toHaveLength(0);

    await service.publishVerifiedDigest({
      digestId: "digest-ok",
      articles: [{ articleId: "a1", title: "Story 1", sourceUrl: "https://electrek.co/news/one" }],
    });

    await expect(
      service.publishVerifiedDigest({
        digestId: "digest-dup-stored",
        articles: [
          { articleId: "a3", title: "Fresh Story", sourceUrl: "https://electrek.co/news/two" },
          { articleId: "a4", title: "Already Published", sourceUrl: "https://electrek.co/news/one/" },
        ],
      }),
    ).rejects.toMatchObject({ code: "DUPLICATE_SOURCE_URL" });

    expect(await ports.store.listPublishedUrls()).toHaveLength(1);
    expect(await ports.store.listQuarantinedCitations()).toHaveLength(2);
  });

  it("fails closed and quarantines malformed, http-disallowed, private/SSRF, unverified, and empty digests", async () => {
    const ports = createInMemorySourceDedupGuardPorts();
    const service = new EvNewsSourceDedupGuardService(ports.store, ports.outbox, {
      verifiedDomains: ["electrek.co"],
    });

    await expect(
      service.publishVerifiedDigest({ digestId: "digest-empty", articles: [] }),
    ).rejects.toMatchObject({ code: "EMPTY_DIGEST" });

    await expect(
      service.publishVerifiedDigest({
        digestId: "digest-malformed",
        articles: [{ articleId: "a1", title: "Bad", sourceUrl: "not-a-url" }],
      }),
    ).rejects.toBeInstanceOf(SourceDedupGuardError);

    await expect(
      service.publishVerifiedDigest({
        digestId: "digest-http",
        articles: [{ articleId: "a2", title: "HTTP", sourceUrl: "http://electrek.co/story" }],
      }),
    ).rejects.toMatchObject({ code: "UNVERIFIED_SOURCE_URL" });

    await expect(
      service.publishVerifiedDigest({
        digestId: "digest-ssrf",
        articles: [{ articleId: "a3", title: "Local", sourceUrl: "https://127.0.0.1/secret" }],
      }),
    ).rejects.toMatchObject({ code: "UNVERIFIED_SOURCE_URL" });

    await expect(
      service.publishVerifiedDigest({
        digestId: "digest-unverified",
        articles: [{ articleId: "a4", title: "Spam", sourceUrl: "https://spam.example/ev" }],
      }),
    ).rejects.toMatchObject({ code: "UNVERIFIED_SOURCE_URL" });

    expect(await ports.store.listPublishedUrls()).toHaveLength(0);
    expect(await ports.store.listQuarantinedCitations()).toHaveLength(4);
  });
});
