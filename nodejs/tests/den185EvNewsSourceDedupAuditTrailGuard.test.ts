import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  EvNewsSourceDedupAuditTrailGuardService,
  SOURCE_DEDUP_AUDIT_DEFAULTS,
  SourceDedupAuditError,
  canonicalizeAuditedSourceUrl,
  createInMemorySourceDedupAuditPorts,
  parseSourceDedupAuditConfig,
} from "../src/services/dedupEngine/sourceDedupAuditTrailGuard.js";

describe("DEN-185 EV news source dedup & citation guardrail: audit trail", () => {
  it("parses Twelve-Factor audit trail config safely without blank-env coercion", () => {
    expect(parseSourceDedupAuditConfig({}, {})).toEqual({
      verifiedDomains: [...SOURCE_DEDUP_AUDIT_DEFAULTS.verifiedDomains],
      allowHttp: false,
      maxChainEntries: SOURCE_DEDUP_AUDIT_DEFAULTS.maxChainEntries,
    });

    expect(
      parseSourceDedupAuditConfig(
        {},
        {
          DEN_DEDUP_AUDIT_VERIFIED_DOMAINS_CSV: "  Electrek.CO , InsideEVs.com , ",
          DEN_DEDUP_AUDIT_ALLOW_HTTP: "true",
          DEN_DEDUP_AUDIT_MAX_CHAIN_ENTRIES: "512",
        },
      ),
    ).toEqual({
      verifiedDomains: ["electrek.co", "insideevs.com"],
      allowHttp: true,
      maxChainEntries: 512,
    });

    expect(
      parseSourceDedupAuditConfig(
        {},
        {
          DEN_DEDUP_AUDIT_VERIFIED_DOMAINS_CSV: "   ",
          DEN_DEDUP_AUDIT_ALLOW_HTTP: "",
          DEN_DEDUP_AUDIT_MAX_CHAIN_ENTRIES: "   ",
        },
      ),
    ).toEqual({
      verifiedDomains: [...SOURCE_DEDUP_AUDIT_DEFAULTS.verifiedDomains],
      allowHttp: false,
      maxChainEntries: SOURCE_DEDUP_AUDIT_DEFAULTS.maxChainEntries,
    });
  });

  it("canonicalizes URLs deterministically and rejects embedded credentials, private/SSRF hosts, and non-HTTPS by default", () => {
    expect(
      canonicalizeAuditedSourceUrl(
        "HTTPS://Electrek.CO.:443/2026/12/30/ev-news/?utm_source=x&z=9&fbclid=1&a=1#top",
        { allowHttp: false },
      ),
    ).toBe("https://electrek.co/2026/12/30/ev-news?a=1&z=9");

    expect(
      canonicalizeAuditedSourceUrl("http://electrek.co:80/news/", { allowHttp: true }),
    ).toBe("http://electrek.co/news");

    for (const badUrl of [
      "",
      "not-a-url",
      "ftp://electrek.co/news",
      "http://electrek.co/news",
      "https://user:pass@ev-news.example.com/article",
      "https://localhost/internal",
      "https://127.0.0.1/admin",
      "https://169.254.169.254/latest/meta-data",
      "https://10.0.0.5/private",
      "https://172.16.0.10/private",
      "https://192.168.1.50/private",
      "https://100.64.0.1/cgnat",
      "https://0.0.0.0/zero",
      "https://[::1]/loopback",
      "https://[fc00::1]/ula",
      "https://[fe80::1]/linklocal",
      "https://service.internal/api",
      "https://printer.local/status",
    ]) {
      expect(() => canonicalizeAuditedSourceUrl(badUrl, { allowHttp: false })).toThrowError(
        SourceDedupAuditError,
      );
    }
  });

  it("admits unique verified submissions, builds a verifiable SHA-256 hash-chained audit trail, and enforces FSM state transitions", async () => {
    const ports = createInMemorySourceDedupAuditPorts();
    let tick = Date.parse("2026-12-30T11:45:00.000Z");
    const service = new EvNewsSourceDedupAuditTrailGuardService(ports.store, ports.outbox, {
      verifiedDomains: ["electrek.co", "insideevs.com"],
      now: () => {
        tick += 1000;
        return new Date(tick);
      },
    });

    const admitted = await service.evaluateAndAuditSubmission({
      articleId: " den-185-art-1 ",
      title: "Solid-State EV Battery Pilot Line",
      sourceUrl: "https://www.electrek.co/2026/12/30/pilot-line/?utm_medium=rss&k=2&a=1",
      citations: [
        "https://insideevs.com/news/pilot-line-data/",
        "https://insideevs.com/news/pilot-line-data/?utm_source=dup",
      ],
      actorRole: "ingestion-worker",
      correlationId: "corr-1",
    });

    expect(admitted.articleId).toBe("den-185-art-1");
    expect(admitted.state).toBe("VERIFIED");
    expect(admitted.canonicalUrl).toBe("https://www.electrek.co/2026/12/30/pilot-line?a=1&k=2");
    expect(admitted.verifiedCitationCount).toBe(1);
    expect(admitted.auditEntryHash).toMatch(/^[a-f0-9]{64}$/);

    const published = await service.transitionArticleState({
      articleId: "den-185-art-1",
      targetState: "PUBLISHED",
      actorRole: "owner",
      correlationId: "corr-2",
      justification: "Owner verified source and citations",
    });
    expect(published.fromState).toBe("VERIFIED");
    expect(published.toState).toBe("PUBLISHED");

    const trail = await service.getAuditTrailForArticle("den-185-art-1");
    expect(trail).toHaveLength(2);
    expect(trail[0].sequence).toBe(1);
    expect(trail[1].sequence).toBe(2);
    expect(trail[1].prevHash).toBe(trail[0].entryHash);

    const verification = await service.verifyAuditChain();
    expect(verification).toEqual({ valid: true, checkedCount: 2 });
    await expect(service.assertAuditChainIntegrity()).resolves.toEqual({ valid: true, checkedCount: 2 });

    // Illegal transition from PUBLISHED -> QUARANTINED fails closed
    await expect(
      service.transitionArticleState({
        articleId: "den-185-art-1",
        targetState: "QUARANTINED",
        actorRole: "owner",
        correlationId: "corr-3",
        justification: "Should be blocked",
      }),
    ).rejects.toMatchObject({ code: "INVALID_STATE_TRANSITION" });

    // Unknown article transition fails closed
    await expect(
      service.transitionArticleState({
        articleId: "does-not-exist",
        targetState: "PUBLISHED",
        actorRole: "owner",
        correlationId: "corr-4",
      }),
    ).rejects.toMatchObject({ code: "ARTICLE_NOT_FOUND" });
  });

  it("quarantines duplicate URLs, unverified domains, missing/unverified citations, and supports owner-only quarantine override", async () => {
    const ports = createInMemorySourceDedupAuditPorts();
    const service = new EvNewsSourceDedupAuditTrailGuardService(ports.store, ports.outbox, {
      verifiedDomains: ["electrek.co", "insideevs.com"],
      now: () => new Date("2026-12-30T11:50:00.000Z"),
    });

    // Missing actor / missing articleId fail closed before storage mutation
    await expect(
      service.evaluateAndAuditSubmission({
        articleId: "a1",
        title: "No actor",
        sourceUrl: "https://electrek.co/1",
        citations: ["https://insideevs.com/1"],
        actorRole: "  ",
      }),
    ).rejects.toMatchObject({ code: "INVALID_ACTOR" });

    await expect(
      service.evaluateAndAuditSubmission({
        articleId: "  ",
        title: "No id",
        sourceUrl: "https://electrek.co/1",
        citations: ["https://insideevs.com/1"],
        actorRole: "ingestion-worker",
      }),
    ).rejects.toMatchObject({ code: "MISSING_ARTICLE_ID" });

    // Unverified source domain -> quarantined + audited
    await expect(
      service.evaluateAndAuditSubmission({
        articleId: "unverified-src",
        title: "Unverified Blog",
        sourceUrl: "https://untrusted-rumor.example.com/ev",
        citations: ["https://insideevs.com/1"],
        actorRole: "ingestion-worker",
      }),
    ).rejects.toMatchObject({ code: "UNVERIFIED_SOURCE_DOMAIN" });

    // Missing citations -> quarantined
    await expect(
      service.evaluateAndAuditSubmission({
        articleId: "no-citations",
        title: "Missing Citations",
        sourceUrl: "https://electrek.co/no-cit",
        citations: [],
        actorRole: "ingestion-worker",
      }),
    ).rejects.toMatchObject({ code: "MISSING_CITATIONS" });

    // Unverified citation domain -> quarantined
    await expect(
      service.evaluateAndAuditSubmission({
        articleId: "bad-citation",
        title: "Bad Citation",
        sourceUrl: "https://electrek.co/bad-cit",
        citations: ["https://rumor-mill.example.com/post"],
        actorRole: "ingestion-worker",
      }),
    ).rejects.toMatchObject({ code: "UNVERIFIED_CITATION_DOMAIN" });

    // Invalid source URL -> quarantined
    await expect(
      service.evaluateAndAuditSubmission({
        articleId: "bad-url",
        title: "Bad URL",
        sourceUrl: "https://127.0.0.1/ssrf",
        citations: ["https://insideevs.com/1"],
        actorRole: "ingestion-worker",
      }),
    ).rejects.toMatchObject({ code: "INVALID_SOURCE_URL" });

    // Admit valid article, then test duplicate URL quarantine
    await service.evaluateAndAuditSubmission({
      articleId: "orig-1",
      title: "Original",
      sourceUrl: "https://electrek.co/2026/12/30/orig",
      citations: ["https://insideevs.com/ref-1"],
      actorRole: "ingestion-worker",
    });

    await expect(
      service.evaluateAndAuditSubmission({
        articleId: "dup-1",
        title: "Duplicate",
        sourceUrl: "https://electrek.co/2026/12/30/orig/?utm_source=x",
        citations: ["https://insideevs.com/ref-1"],
        actorRole: "ingestion-worker",
      }),
    ).rejects.toMatchObject({ code: "DUPLICATE_SOURCE_URL" });

    expect(await ports.store.listAdmittedArticles()).toHaveLength(1);
    expect((await ports.store.listQuarantinedRecords()).map((q) => q.reason)).toEqual([
      "UNVERIFIED_SOURCE_DOMAIN",
      "MISSING_CITATIONS",
      "UNVERIFIED_CITATION_DOMAIN",
      "INVALID_SOURCE_URL",
      "DUPLICATE_SOURCE_URL",
    ]);

    // Non-owner cannot release quarantined item to VERIFIED
    await expect(
      service.transitionArticleState({
        articleId: "bad-citation",
        targetState: "VERIFIED",
        actorRole: "ingestion-worker",
        justification: "Unauthorized override",
      }),
    ).rejects.toMatchObject({ code: "INVALID_STATE_TRANSITION" });

    // Owner without justification cannot release quarantined item
    await expect(
      service.transitionArticleState({
        articleId: "bad-citation",
        targetState: "VERIFIED",
        actorRole: "owner",
        justification: "  ",
      }),
    ).rejects.toMatchObject({ code: "INVALID_STATE_TRANSITION" });

    // Owner with explicit justification releases quarantined item to VERIFIED
    const overrideEntry = await service.transitionArticleState({
      articleId: "bad-citation",
      targetState: "VERIFIED",
      actorRole: "owner",
      justification: "Owner manually verified primary manufacturer press release",
    });
    expect(overrideEntry.fromState).toBe("QUARANTINED");
    expect(overrideEntry.toState).toBe("VERIFIED");

    const integrity = await service.verifyAuditChain();
    expect(integrity.valid).toBe(true);
    expect(integrity.checkedCount).toBe(7);
  });

  it("detects audit chain tampering immediately via verifyAuditChain and assertAuditChainIntegrity", async () => {
    const ports = createInMemorySourceDedupAuditPorts();
    const service = new EvNewsSourceDedupAuditTrailGuardService(ports.store, ports.outbox, {
      verifiedDomains: ["electrek.co", "insideevs.com"],
      now: () => new Date("2026-12-30T11:55:00.000Z"),
    });

    await service.evaluateAndAuditSubmission({
      articleId: "chain-1",
      title: "Chain Article 1",
      sourceUrl: "https://electrek.co/chain-1",
      citations: ["https://insideevs.com/c1"],
      actorRole: "ingestion-worker",
    });
    await service.evaluateAndAuditSubmission({
      articleId: "chain-2",
      title: "Chain Article 2",
      sourceUrl: "https://electrek.co/chain-2",
      citations: ["https://insideevs.com/c2"],
      actorRole: "ingestion-worker",
    });

    expect((await service.verifyAuditChain()).valid).toBe(true);

    // Mutate stored audit entry directly to simulate tampering
    ports.tamperAuditEntryForTest(0, { actorRole: "spoofed-role" });
    const check = await service.verifyAuditChain();
    expect(check.valid).toBe(false);
    expect(check.brokenAtSequence).toBe(1);
    await expect(service.assertAuditChainIntegrity()).rejects.toMatchObject({
      code: "AUDIT_CHAIN_TAMPERED",
    });

    // prevHash tampering on entry 2
    const ports2 = createInMemorySourceDedupAuditPorts();
    const svc2 = new EvNewsSourceDedupAuditTrailGuardService(ports2.store, ports2.outbox, {
      verifiedDomains: ["electrek.co", "insideevs.com"],
      maxChainEntries: 2,
    });
    await svc2.evaluateAndAuditSubmission({
      articleId: "c1",
      title: "C1",
      sourceUrl: "https://electrek.co:8443/c1",
      citations: ["https://insideevs.com/c1"],
      actorRole: "ingestion-worker",
    });
    await svc2.transitionArticleState({
      articleId: "c1",
      targetState: "QUARANTINED",
      actorRole: "owner",
    });
    // Exceeding configured maxChainEntries fails closed
    await expect(
      svc2.evaluateAndAuditSubmission({
        articleId: "c2",
        title: "C2",
        sourceUrl: "https://electrek.co/c2",
        citations: ["https://insideevs.com/c2"],
        actorRole: "ingestion-worker",
      }),
    ).rejects.toMatchObject({ code: "AUDIT_CHAIN_TAMPERED" });

    ports2.tamperAuditEntryForTest(1, { prevHash: "f".repeat(64) });
    expect((await svc2.verifyAuditChain()).valid).toBe(false);

    ports2.tamperAuditEntryForTest(0, { sequence: 99 });
    expect((await svc2.verifyAuditChain()).brokenAtSequence).toBe(99);

    // Malformed citation URL & transition input guards
    await expect(
      svc2.transitionArticleState({ articleId: "c1", targetState: "PUBLISHED", actorRole: "  " }),
    ).rejects.toMatchObject({ code: "INVALID_ACTOR" });
    await expect(
      svc2.transitionArticleState({ articleId: "  ", targetState: "PUBLISHED", actorRole: "owner" }),
    ).rejects.toMatchObject({ code: "MISSING_ARTICLE_ID" });

    const ports3 = createInMemorySourceDedupAuditPorts();
    const svc3 = new EvNewsSourceDedupAuditTrailGuardService(ports3.store, ports3.outbox, {
      verifiedDomains: ["electrek.co", "insideevs.com"],
    });
    await expect(
      svc3.evaluateAndAuditSubmission({
        articleId: "malformed-cit",
        title: "Bad Citation URL",
        sourceUrl: "https://electrek.co/ok",
        citations: ["not-a-valid-url"],
        actorRole: "ingestion-worker",
      }),
    ).rejects.toMatchObject({ code: "UNVERIFIED_CITATION_DOMAIN" });
    expect(ports3.outboxEvents()).toHaveLength(1);
  });

  it("documents DEN_DEDUP_AUDIT_* environment variables in nodejs/.env.example (12-Factor Factor III)", () => {
    const envExamplePath = path.resolve(process.cwd(), ".env.example");
    const envExample = fs.readFileSync(envExamplePath, "utf8");
    expect(envExample).toMatch(/^DEN_DEDUP_AUDIT_VERIFIED_DOMAINS_CSV=/m);
    expect(envExample).toMatch(/^DEN_DEDUP_AUDIT_ALLOW_HTTP=false$/m);
    expect(envExample).toMatch(/^DEN_DEDUP_AUDIT_MAX_CHAIN_ENTRIES=2048$/m);
  });
});
