import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  EvNewsSourceDedupInputValidationGuardService,
  SOURCE_DEDUP_INPUT_VALIDATION_DEFAULTS,
  SourceDedupInputValidationError,
  canonicalizeValidatedSourceUrl,
  createInMemorySourceDedupInputValidationPorts,
  parseSourceDedupInputValidationConfig,
} from "../src/services/dedupEngine/sourceDedupInputValidationGuard.js";

describe("DEN-191 EV news source dedup & citation guardrail: input validation", () => {
  it("parses Twelve-Factor input validation config safely without blank-env coercion", () => {
    expect(parseSourceDedupInputValidationConfig({}, {})).toEqual({
      verifiedDomains: [...SOURCE_DEDUP_INPUT_VALIDATION_DEFAULTS.verifiedDomains],
      allowHttp: false,
      maxTitleLength: SOURCE_DEDUP_INPUT_VALIDATION_DEFAULTS.maxTitleLength,
      maxUrlLength: SOURCE_DEDUP_INPUT_VALIDATION_DEFAULTS.maxUrlLength,
      maxCitations: SOURCE_DEDUP_INPUT_VALIDATION_DEFAULTS.maxCitations,
    });

    expect(
      parseSourceDedupInputValidationConfig(
        {},
        {
          DEN_DEDUP_VALIDATION_VERIFIED_DOMAINS_CSV: "   ",
          DEN_DEDUP_VALIDATION_ALLOW_HTTP: "",
          DEN_DEDUP_VALIDATION_MAX_TITLE_LENGTH: " ",
          DEN_DEDUP_VALIDATION_MAX_URL_LENGTH: "",
          DEN_DEDUP_VALIDATION_MAX_CITATIONS: " ",
        },
      ),
    ).toEqual({
      verifiedDomains: [...SOURCE_DEDUP_INPUT_VALIDATION_DEFAULTS.verifiedDomains],
      allowHttp: false,
      maxTitleLength: 240,
      maxUrlLength: 2048,
      maxCitations: 12,
    });

    expect(
      parseSourceDedupInputValidationConfig(
        {},
        {
          DEN_DEDUP_VALIDATION_VERIFIED_DOMAINS_CSV: "Electrek.CO, InsideEVs.com",
          DEN_DEDUP_VALIDATION_ALLOW_HTTP: "true",
          DEN_DEDUP_VALIDATION_MAX_TITLE_LENGTH: "180",
          DEN_DEDUP_VALIDATION_MAX_URL_LENGTH: "1024",
          DEN_DEDUP_VALIDATION_MAX_CITATIONS: "5",
        },
      ),
    ).toEqual({
      verifiedDomains: ["electrek.co", "insideevs.com"],
      allowHttp: true,
      maxTitleLength: 180,
      maxUrlLength: 1024,
      maxCitations: 5,
    });
  });

  it("canonicalizes valid URLs and rejects malformed, oversized, control-char, credentialed, and SSRF/private URLs", () => {
    expect(
      canonicalizeValidatedSourceUrl(
        "HTTPS://Electrek.CO.:443/2026/12/30/ev/?utm_source=feed&z=2&fbclid=x&a=1#frag",
        { allowHttp: false, maxUrlLength: 2048 },
      ),
    ).toBe("https://electrek.co/2026/12/30/ev?a=1&z=2");

    expect(
      canonicalizeValidatedSourceUrl("http://electrek.co:80/path/", { allowHttp: true, maxUrlLength: 2048 }),
    ).toBe("http://electrek.co/path");

    expect(
      canonicalizeValidatedSourceUrl("https://electrek.co:8443/custom", { allowHttp: false, maxUrlLength: 2048 }),
    ).toBe("https://electrek.co:8443/custom");

    const tooLong = `https://electrek.co/${"a".repeat(300)}`;
    expect(() =>
      canonicalizeValidatedSourceUrl(tooLong, { allowHttp: false, maxUrlLength: 120 }),
    ).toThrowError(SourceDedupInputValidationError);

    for (const badUrl of [
      "",
      "not-a-url",
      "https://electrek.co/bad\u0000null",
      "https://electrek.co/bad\nline",
      "javascript:alert(1)",
      "ftp://electrek.co/file",
      "http://electrek.co/insecure",
      "https://user:pass@ev-news.example.com/article",
      "https://localhost/internal",
      "https://sub.localhost/internal",
      "https://127.0.0.1/admin",
      "https://169.254.169.254/latest/meta-data",
      "https://10.0.0.1/private",
      "https://172.16.0.1/private",
      "https://192.168.1.1/private",
      "https://100.64.0.1/cgnat",
      "https://0.0.0.0/zero",
      "https://[::1]/loopback",
      "https://[fc00::1]/ula",
      "https://[fe80::1]/linklocal",
      "https://service.internal/api",
      "https://host.local/status",
    ]) {
      expect(() =>
        canonicalizeValidatedSourceUrl(badUrl, { allowHttp: false, maxUrlLength: 2048 }),
      ).toThrowError(SourceDedupInputValidationError);
    }
  });

  it("rejects malformed payloads, prototype-pollution keys, invalid IDs, injected/oversized titles, and invalid citations fail-closed", async () => {
    const ports = createInMemorySourceDedupInputValidationPorts();
    const service = new EvNewsSourceDedupInputValidationGuardService(ports.store, ports.outbox, {
      verifiedDomains: ["electrek.co", "insideevs.com"],
      maxTitleLength: 80,
      maxCitations: 2,
      now: () => new Date("2026-12-30T14:05:00.000Z"),
    });

    // Non-object / null / array payloads
    await expect(service.validateAndAdmitSubmission(null)).rejects.toMatchObject({ code: "MALFORMED_PAYLOAD" });
    await expect(service.validateAndAdmitSubmission(["invalid"])).rejects.toMatchObject({ code: "MALFORMED_PAYLOAD" });

    // Prototype pollution own-property guard
    const polluted = JSON.parse(
      '{"__proto__":{"polluted":true},"articleId":"art-1","title":"OK","sourceUrl":"https://electrek.co/1","citations":["https://insideevs.com/1"]}',
    );
    await expect(service.validateAndAdmitSubmission(polluted)).rejects.toMatchObject({ code: "MALFORMED_PAYLOAD" });

    // Invalid articleId (blank, illegal chars, control chars)
    await expect(
      service.validateAndAdmitSubmission({
        articleId: "  ",
        title: "Valid EV Title",
        sourceUrl: "https://electrek.co/1",
        citations: ["https://insideevs.com/1"],
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARTICLE_ID" });

    await expect(
      service.validateAndAdmitSubmission({
        articleId: "../etc/passwd",
        title: "Valid EV Title",
        sourceUrl: "https://electrek.co/1",
        citations: ["https://insideevs.com/1"],
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARTICLE_ID" });

    // Invalid title (blank, script injection, javascript URI, control chars, oversized)
    for (const badTitle of [
      "   ",
      "Breaking <script>alert(1)</script> EV",
      "Click javascript:void(0) now",
      "Line\u0000Break",
      "A".repeat(81),
    ]) {
      await expect(
        service.validateAndAdmitSubmission({
          articleId: "art-title-bad",
          title: badTitle,
          sourceUrl: "https://electrek.co/1",
          citations: ["https://insideevs.com/1"],
        }),
      ).rejects.toMatchObject({ code: "INVALID_TITLE" });
    }

    // Invalid sourceUrl & unverified domain
    await expect(
      service.validateAndAdmitSubmission({
        articleId: "art-bad-url",
        title: "Bad URL",
        sourceUrl: "https://127.0.0.1/ssrf",
        citations: ["https://insideevs.com/1"],
      }),
    ).rejects.toMatchObject({ code: "INVALID_SOURCE_URL" });

    await expect(
      service.validateAndAdmitSubmission({
        articleId: "art-unverified-src",
        title: "Unverified Source",
        sourceUrl: "https://untrusted-blog.example.com/ev",
        citations: ["https://insideevs.com/1"],
      }),
    ).rejects.toMatchObject({ code: "UNVERIFIED_SOURCE_DOMAIN" });

    // Invalid citations (not array, empty, exceeds maxCitations, non-string element, malformed URL, unverified domain)
    await expect(
      service.validateAndAdmitSubmission({
        articleId: "art-cit-empty",
        title: "Empty Citations",
        sourceUrl: "https://electrek.co/c1",
        citations: [],
      }),
    ).rejects.toMatchObject({ code: "INVALID_CITATIONS" });

    await expect(
      service.validateAndAdmitSubmission({
        articleId: "art-cit-too-many",
        title: "Too Many Citations",
        sourceUrl: "https://electrek.co/c2",
        citations: [
          "https://insideevs.com/1",
          "https://insideevs.com/2",
          "https://insideevs.com/3",
        ],
      }),
    ).rejects.toMatchObject({ code: "INVALID_CITATIONS" });

    await expect(
      service.validateAndAdmitSubmission({
        articleId: "art-cit-non-str",
        title: "Non-string Citation",
        sourceUrl: "https://electrek.co/c3",
        citations: [123],
      }),
    ).rejects.toMatchObject({ code: "INVALID_CITATIONS" });

    await expect(
      service.validateAndAdmitSubmission({
        articleId: "art-cit-malformed",
        title: "Malformed Citation",
        sourceUrl: "https://electrek.co/c4",
        citations: ["not-a-url"],
      }),
    ).rejects.toMatchObject({ code: "UNVERIFIED_CITATION_DOMAIN" });

    await expect(
      service.validateAndAdmitSubmission({
        articleId: "art-cit-unverified",
        title: "Unverified Citation",
        sourceUrl: "https://electrek.co/c5",
        citations: ["https://rumor.example.com/ev"],
      }),
    ).rejects.toMatchObject({ code: "UNVERIFIED_CITATION_DOMAIN" });

    expect(await ports.store.listAdmittedSources()).toHaveLength(0);
    expect((await ports.store.listQuarantinedRecords()).length).toBeGreaterThanOrEqual(10);
  });

  it("admits valid submissions atomically, deduplicates canonical URLs, and enforces atomic fail-closed batch validation", async () => {
    const ports = createInMemorySourceDedupInputValidationPorts();
    const service = new EvNewsSourceDedupInputValidationGuardService(ports.store, ports.outbox, {
      verifiedDomains: ["electrek.co", "insideevs.com"],
    });

    const first = await service.validateAndAdmitSubmission({
      articleId: "den-191-ok-1",
      title: "Battery Recycling Plant Reaches Commercial Scale",
      sourceUrl: "https://www.electrek.co/2026/12/30/recycling/?utm_source=rss&k=2&a=1",
      citations: [
        "https://insideevs.com/news/recycling-1/",
        "https://insideevs.com/news/recycling-1/?utm_medium=dup",
      ],
      actorRole: "ingestion-worker",
    });
    expect(first.canonicalUrl).toBe("https://www.electrek.co/2026/12/30/recycling?a=1&k=2");
    expect(first.verifiedCitationCount).toBe(1);

    // Duplicate canonical URL fails closed
    await expect(
      service.validateAndAdmitSubmission({
        articleId: "den-191-dup-1",
        title: "Duplicate Story",
        sourceUrl: "https://www.electrek.co/2026/12/30/recycling/?a=1&k=2&fbclid=xyz",
        citations: ["https://insideevs.com/news/recycling-1/"],
      }),
    ).rejects.toMatchObject({ code: "DUPLICATE_SOURCE_URL" });

    // Batch with intra-batch duplicate fails closed with zero partial admission
    await expect(
      service.validateBatchFailClosed([
        {
          articleId: "batch-1",
          title: "Batch Fresh 1",
          sourceUrl: "https://electrek.co/2026/12/30/batch-1",
          citations: ["https://insideevs.com/news/b1"],
        },
        {
          articleId: "batch-2",
          title: "Batch Dup of 1",
          sourceUrl: "https://electrek.co/2026/12/30/batch-1/?utm_source=dup",
          citations: ["https://insideevs.com/news/b1"],
        },
      ]),
    ).rejects.toMatchObject({ code: "DUPLICATE_SOURCE_URL" });
    expect(await ports.store.listAdmittedSources()).toHaveLength(1);

    // Empty / non-array batch fails closed
    await expect(service.validateBatchFailClosed([])).rejects.toMatchObject({ code: "MALFORMED_PAYLOAD" });

    // Valid batch admits all atomically
    const batchResults = await service.validateBatchFailClosed([
      {
        articleId: "batch-ok-1",
        title: "Batch Valid 1",
        sourceUrl: "https://electrek.co/2026/12/30/batch-ok-1",
        citations: ["https://insideevs.com/news/ok1"],
      },
      {
        articleId: "batch-ok-2",
        title: "Batch Valid 2",
        sourceUrl: "https://electrek.co/2026/12/30/batch-ok-2",
        citations: ["https://insideevs.com/news/ok2"],
      },
    ]);
    expect(batchResults).toHaveLength(2);
    expect(await ports.store.listAdmittedSources()).toHaveLength(3);
  });

  it("documents DEN_DEDUP_VALIDATION_* environment variables in nodejs/.env.example (12-Factor Factor III)", () => {
    const envExamplePath = path.resolve(process.cwd(), ".env.example");
    const envExample = fs.readFileSync(envExamplePath, "utf8");
    expect(envExample).toMatch(/^DEN_DEDUP_VALIDATION_VERIFIED_DOMAINS_CSV=/m);
    expect(envExample).toMatch(/^DEN_DEDUP_VALIDATION_ALLOW_HTTP=false$/m);
    expect(envExample).toMatch(/^DEN_DEDUP_VALIDATION_MAX_TITLE_LENGTH=240$/m);
    expect(envExample).toMatch(/^DEN_DEDUP_VALIDATION_MAX_URL_LENGTH=2048$/m);
    expect(envExample).toMatch(/^DEN_DEDUP_VALIDATION_MAX_CITATIONS=12$/m);
  });
});
