import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  EvNewsSourceDedupGuardService,
  SourceDedupGuardError,
  canonicalizeSourceUrl,
  createInMemorySourceDedupGuardPorts,
  parseVerifiedDomains,
} from "../src/services/dedupEngine/sourceDedupGuard.js";

describe("DEN-136 EV news source deduplication and guardrail citation check", () => {
  it("canonicalizes source URLs by stripping tracking params, fragments, trailing slashes, trailing host dots, and sorting query params", () => {
    expect(
      canonicalizeSourceUrl("HTTPS://Electrek.CO./2026/12/ev-story/?b=2&utm_source=x&fbclid=123&a=1#top"),
    ).toBe("https://electrek.co/2026/12/ev-story?a=1&b=2");
    expect(parseVerifiedDomains(undefined, { DEN_VERIFIED_SOURCE_DOMAINS_CSV: "electrek.co, insideevs.com" })).toEqual([
      "electrek.co",
      "insideevs.com",
    ]);
    expect(parseVerifiedDomains(undefined, {})).toEqual([]);
    expect(() => canonicalizeSourceUrl("https://user:pass@ev-news.example.com/2026/ev-story")).toThrow(
      SourceDedupGuardError,
    );
    expect(() => canonicalizeSourceUrl("javascript:alert(1)")).toThrow(SourceDedupGuardError);
  });

  it("publishes unique verified articles atomically and records audit + outbox event", async () => {
    const ports = createInMemorySourceDedupGuardPorts();
    const service = new EvNewsSourceDedupGuardService(ports.store, ports.outbox, {
      verifiedDomains: ["electrek.co", "insideevs.com"],
      now: () => new Date("2026-12-29T20:45:00.000Z"),
    });

    const result = await service.publishVerifiedDigest({
      digestId: "digest-001",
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

  it("fails closed and quarantines duplicate URLs (in-batch including reordered params and previously published) with zero state corruption", async () => {
    const ports = createInMemorySourceDedupGuardPorts();
    const service = new EvNewsSourceDedupGuardService(ports.store, ports.outbox, {
      verifiedDomains: ["electrek.co"],
    });

    // In-batch duplicate with reordered query params and trailing dot
    await expect(
      service.publishVerifiedDigest({
        digestId: "digest-dup-batch",
        articles: [
          { articleId: "a1", title: "Story 1", sourceUrl: "https://electrek.co./news/one?z=9&a=1&utm_source=a" },
          { articleId: "a2", title: "Story 1 Dup", sourceUrl: "https://electrek.co/news/one?a=1&z=9&utm_source=b" },
        ],
      }),
    ).rejects.toMatchObject({ code: "DUPLICATE_SOURCE_URL" });
    expect(await ports.store.listPublishedUrls()).toHaveLength(0);

    // Publish first, then reject already-published duplicate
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

    // Only the original 1 URL should be published (atomic rollback of digest-dup-stored)
    expect(await ports.store.listPublishedUrls()).toHaveLength(1);
    expect(await ports.store.listQuarantinedCitations()).toHaveLength(2);
  });

  it("fails closed and quarantines malformed, private/SSRF (IPv4/IPv6/CGNAT/localhost), HTTP, blank articleId, or unverified URLs", async () => {
    const ports = createInMemorySourceDedupGuardPorts();
    const service = new EvNewsSourceDedupGuardService(ports.store, ports.outbox, {
      verifiedDomains: [],
    });

    await expect(
      service.publishVerifiedDigest({
        digestId: "  ",
        articles: [],
      }),
    ).rejects.toMatchObject({ code: "EMPTY_DIGEST" });

    await expect(
      service.publishVerifiedDigest({
        digestId: "digest-blank-article",
        articles: [{ articleId: "   ", title: "No ID", sourceUrl: "https://electrek.co/ev" }],
      }),
    ).rejects.toMatchObject({ code: "MALFORMED_SOURCE_URL" });

    await expect(
      service.publishVerifiedDigest({
        digestId: "digest-malformed",
        articles: [{ articleId: "a1", title: "Bad", sourceUrl: "not-a-url" }],
      }),
    ).rejects.toBeInstanceOf(SourceDedupGuardError);

    await expect(
      service.publishVerifiedDigest({
        digestId: "digest-http-denied",
        articles: [{ articleId: "a-http", title: "Plain HTTP", sourceUrl: "http://electrek.co/ev" }],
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
        service.publishVerifiedDigest({
          digestId: `digest-ssrf-${idx}`,
          articles: [{ articleId: `ssrf-${idx}`, title: "SSRF", sourceUrl: url }],
        }),
      ).rejects.toMatchObject({ code: "UNVERIFIED_SOURCE_URL" });
    }

    const strictService = new EvNewsSourceDedupGuardService(ports.store, ports.outbox, {
      verifiedDomains: ["electrek.co"],
      allowHttp: true,
    });
    await expect(
      strictService.publishVerifiedDigest({
        digestId: "digest-unverified",
        articles: [{ articleId: "a3", title: "Spam", sourceUrl: "https://spam.example/ev" }],
      }),
    ).rejects.toMatchObject({ code: "UNVERIFIED_SOURCE_URL" });

    // HTTP is permitted only when allowHttp is explicitly enabled
    const httpOk = await strictService.publishVerifiedDigest({
      digestId: "digest-http-allowed",
      articles: [{ articleId: "a-http-ok", title: "Allowed HTTP", sourceUrl: "http://electrek.co/ev-http" }],
    });
    expect(httpOk.publishedCount).toBe(1);
    expect(await ports.store.listPublishedUrls()).toEqual(["http://electrek.co/ev-http"]);
    expect(await ports.store.listQuarantinedCitations()).toHaveLength(ssrfUrls.length + 4);
  });

  it("documents DEN_VERIFIED_SOURCE_DOMAINS_CSV and DEN_DEDUP_ALLOW_HTTP in nodejs/.env.example (12-Factor Factor III)", () => {
    const envExamplePath = path.resolve(process.cwd(), ".env.example");
    const envExample = fs.readFileSync(envExamplePath, "utf8");
    expect(envExample).toMatch(/^DEN_VERIFIED_SOURCE_DOMAINS_CSV=$/m);
    expect(envExample).toMatch(/^DEN_DEDUP_ALLOW_HTTP=false$/m);
  });
});
