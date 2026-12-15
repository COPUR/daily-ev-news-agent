import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  PoliteRateLimiter,
  ThematicAssetConfigError,
  ThematicAssetService,
  classifyAssetLicence,
  formatCreditsFile,
  isReusableLicence,
  parseRetryAfterMs,
  redactAssetSecrets,
  resolveThematicAssetsConfigFromEnv,
  withRateLimitedRetries,
} from "../src/services/thematicAssets/index.js";
import {
  S3ThematicAssetStore,
  WikimediaCommonsAdapter,
} from "../src/infrastructure/thematicAssets/index.js";

describe("DEN-105 thematic asset licence filtering and blocklists", () => {
  it("accepts CC0, PD, CC BY, and CC BY-SA while rejecting NC, ND, copyright, and empty licences", () => {
    expect(classifyAssetLicence("CC0 1.0")).toBe("cc0");
    expect(classifyAssetLicence("Public domain")).toBe("pd");
    expect(classifyAssetLicence("CC BY 4.0")).toBe("cc-by");
    expect(classifyAssetLicence("CC-BY-SA 3.0")).toBe("cc-by-sa");

    expect(isReusableLicence("CC0")).toBe(true);
    expect(isReusableLicence("Public Domain")).toBe(true);
    expect(isReusableLicence("CC BY 4.0")).toBe(true);
    expect(isReusableLicence("CC BY-SA 4.0")).toBe(true);

    expect(isReusableLicence("CC BY-NC 2.0")).toBe(false);
    expect(isReusableLicence("CC BY-NC-SA 4.0")).toBe(false);
    expect(isReusableLicence("CC BY-ND 4.0")).toBe(false);
    expect(isReusableLicence("All rights reserved")).toBe(false);
    expect(isReusableLicence("")).toBe(false);
  });

  it("filters blocked title terms and writes reusable-only manifest + credits.txt", async () => {
    const storedObjects = new Map<string, { body: Buffer; metadata: Record<string, string> }>();
    let savedManifest: unknown = null;
    const cfg = resolveThematicAssetsConfigFromEnv({
      DEN_ASSETS_S3_BUCKET: "den-thematic-assets",
      DEN_ASSETS_TITLE_BLOCKLIST_CSV: "watermarked,selfie",
    });

    const service = new ThematicAssetService({
      config: cfg,
      store: {
        async putAssetObject(input) {
          storedObjects.set(input.key, { body: Buffer.from(input.body), metadata: input.metadata });
          return { key: input.key, etag: "e1", versionId: "v1" };
        },
        async putManifest(m) {
          savedManifest = m;
        },
        async getManifest() {
          return null;
        },
      },
      adapters: [
        {
          name: "wikimedia",
          async search() {
            return [
              {
                id: "ok-1",
                source: "wikimedia",
                mediaType: "image",
                title: "Turkish Parliament vote chamber",
                sourceUrl: "https://commons.wikimedia.org/wiki/File:Vote.jpg",
                downloadUrl: "https://upload.wikimedia.org/vote.jpg",
                licence: "CC BY-SA 4.0",
                licenceUrl: "https://creativecommons.org/licenses/by-sa/4.0/",
                author: "Ahmet Yilmaz",
                attribution: "Ahmet Yilmaz (CC BY-SA 4.0)",
                contentType: "image/jpeg",
              },
              {
                id: "blocked-title",
                source: "wikimedia",
                mediaType: "image",
                title: "Watermarked commercial photo",
                sourceUrl: "https://commons.wikimedia.org/wiki/File:Bad.jpg",
                downloadUrl: "https://upload.wikimedia.org/bad.jpg",
                licence: "CC BY 4.0",
                licenceUrl: "https://creativecommons.org/licenses/by/4.0/",
                author: "Someone",
                attribution: "Someone",
                contentType: "image/jpeg",
              },
              {
                id: "nc-rejected",
                source: "wikimedia",
                mediaType: "image",
                title: "Non commercial road photo",
                sourceUrl: "https://commons.wikimedia.org/wiki/File:Nc.jpg",
                downloadUrl: "https://upload.wikimedia.org/nc.jpg",
                licence: "CC BY-NC 4.0",
                licenceUrl: "https://creativecommons.org/licenses/by-nc/4.0/",
                author: "NC Owner",
                attribution: "NC Owner",
                contentType: "image/jpeg",
              },
            ];
          },
          async download() {
            return Buffer.from("clean-image");
          },
        },
      ],
    });

    const result = await service.ingestTheme({ theme: "vote", limit: 10 });
    expect(result.stored).toHaveLength(1);
    expect(result.rejected).toHaveLength(2);
    expect(result.stored[0]!.objectKey).toMatch(/^themes\/vote\//);
    expect(savedManifest).toMatchObject({
      bucket: "den-thematic-assets",
      assets: [
        {
          theme: "vote",
          licence: "CC BY-SA 4.0",
          author: "Ahmet Yilmaz",
        },
      ],
    });

    const credits = formatCreditsFile(result.stored);
    expect(credits).toContain("Ahmet Yilmaz (CC BY-SA 4.0)");
    expect(credits).toContain("https://commons.wikimedia.org/wiki/File:Vote.jpg");
  });
});

describe("DEN-105 Wikimedia HTTP 429 rate-limit, SigV4 S3 store, and secret redaction", () => {
  it("retries Wikimedia HTTP 429 with Retry-After backoff and honors maxRequestsPerMinute cap", async () => {
    let clockMs = 10_000;
    const sleeps: number[] = [];
    const timestamps: number[] = [];
    let attempt = 0;

    const adapter = new WikimediaCommonsAdapter({
      userAgent: "DailyEVNewsTest/1.0",
      maxRequestsPerMinute: 30,
      minDelayMs: 2_000,
      maxRetries: 2,
      baseBackoffMs: 500,
      nowMs: () => clockMs,
      sleep: async (ms) => {
        sleeps.push(ms);
        clockMs += ms;
      },
      fetchImpl: async () => {
        attempt += 1;
        timestamps.push(clockMs);
        if (attempt === 1) {
          return new Response("too many requests", { status: 429, headers: { "Retry-After": "3" } });
        }
        return new Response(
          JSON.stringify({
            query: {
              pages: {
                "77": {
                  pageid: 77,
                  title: "File:Charging_station.jpg",
                  canonicalurl: "https://commons.wikimedia.org/wiki/File:Charging_station.jpg",
                  imageinfo: [
                    {
                      url: "https://upload.wikimedia.org/charging.jpg",
                      mime: "image/jpeg",
                      width: 1080,
                      height: 1920,
                      extmetadata: {
                        LicenseShortName: { value: "CC BY-SA 4.0" },
                        LicenseUrl: { value: "https://creativecommons.org/licenses/by-sa/4.0/" },
                        Artist: { value: "<a href='https://commons.wikimedia.org'>EV Photo</a>" },
                      },
                    },
                  ],
                },
              },
            },
          }),
          { status: 200 },
        );
      },
    });

    const items = await adapter.search("ev charging", 5);
    expect(items).toHaveLength(1);
    expect(items[0]!.author).toBe("EV Photo");
    expect(items[0]!.licence).toBe("CC BY-SA 4.0");
    expect(sleeps[0]).toBeGreaterThanOrEqual(3_000);
    expect(timestamps[1]! - timestamps[0]!).toBeGreaterThanOrEqual(3_000);
  });

  it("signs S3 PUT requests with AWS SigV4 + attribution metadata headers and never leaks credentials", async () => {
    const requests: Array<{ url: string; method: string; headers: Record<string, string> }> = [];
    const accessKey = ["test", "access", "key", "1234"].join("-");
    const secretKey = ["test", "secret", "val", "5678"].join("-");
    const store = new S3ThematicAssetStore({
      endpoint: "https://s3-silo.internal.local:9100",
      bucket: "den-thematic-assets",
      region: "us-east-1",
      accessKey,
      secretKey,
      fetchImpl: async (url, init) => {
        const hdrs: Record<string, string> = {};
        new Headers(init?.headers).forEach((v, k) => {
          hdrs[k.toLowerCase()] = v;
        });
        requests.push({ url: String(url), method: String(init?.method || "GET"), headers: hdrs });
        return new Response("", {
          status: 200,
          headers: { etag: '"abc123"', "x-amz-version-id": "v-001" },
        });
      },
    });

    const put = await store.putAssetObject({
      key: "themes/vote/sample.jpg",
      body: Buffer.from("img-bytes"),
      contentType: "image/jpeg",
      metadata: {
        licence: "CC BY-SA 4.0",
        licence_url: "https://creativecommons.org/licenses/by-sa/4.0/",
        author: "Studio Commons",
        source_url: "https://commons.wikimedia.org/wiki/File:Sample.jpg",
        attribution: "Studio Commons (CC BY-SA 4.0)",
        theme: "vote",
        sha256: crypto.createHash("sha256").update("img-bytes").digest("hex"),
      },
    });

    expect(put.versionId).toBe("v-001");
    expect(requests[0]!.method).toBe("PUT");
    expect(requests[0]!.url).toBe("https://s3-silo.internal.local:9100/den-thematic-assets/themes/vote/sample.jpg");
    expect(requests[0]!.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=/);
    expect(requests[0]!.headers["x-amz-meta-licence"]).toBe("CC BY-SA 4.0");
    expect(requests[0]!.headers["x-amz-meta-author"]).toBe("Studio Commons");
    expect(requests[0]!.headers["x-amz-meta-source-url"]).toBe("https://commons.wikimedia.org/wiki/File:Sample.jpg");

    const cfg = resolveThematicAssetsConfigFromEnv({
      DEN_ASSETS_S3_ENDPOINT: "https://s3-silo.internal.local:9100",
      DEN_ASSETS_S3_ACCESS_KEY: accessKey,
      DEN_ASSETS_S3_SECRET_KEY: secretKey,
      DEN_ASSETS_PEXELS_API_KEY: "pexels-secret-xyz",
    });
    const safe = JSON.stringify(cfg.toSafeSummary());
    expect(safe).not.toContain(accessKey);
    expect(safe).not.toContain(secretKey);
    expect(safe).not.toContain("pexels-secret-xyz");
    expect(cfg.enabledStockProviders).toEqual(["wikimedia", "pexels"]);

    const redacted = redactAssetSecrets(`error using ${accessKey} and ${secretKey}`, [accessKey, secretKey]);
    expect(redacted).not.toContain(accessKey);
    expect(redacted).not.toContain(secretKey);
    expect(redacted).toContain("[REDACTED]");

    expect(() =>
      resolveThematicAssetsConfigFromEnv({
        DEN_ASSETS_S3_ENDPOINT: "https://user:pass@s3.internal.local",
      }),
    ).toThrow(ThematicAssetConfigError);

    expect(() =>
      resolveThematicAssetsConfigFromEnv({
        DEN_ASSETS_RATE_LIMIT_MAX_PER_MIN: "0",
      }),
    ).toThrow(ThematicAssetConfigError);
    expect(() =>
      resolveThematicAssetsConfigFromEnv({
        DEN_ASSETS_S3_ENDPOINT: "ftp://s3.internal.local",
      }),
    ).toThrow(ThematicAssetConfigError);
    expect(() =>
      resolveThematicAssetsConfigFromEnv({
        DEN_ASSETS_S3_BUCKET: "INVALID_BUCKET!",
      }),
    ).toThrow(ThematicAssetConfigError);
  });

  it("handles S3 manifest roundtrips, HTTP error redaction, rate limiter sliding windows, and service error recovery", async () => {
    const accessKey = ["unit", "access", "key", "1234"].join("-");
    const secretKey = ["unit", "secret", "val", "5678"].join("-");
    let mode: "ok" | "not_found" | "fail" = "ok";

    const store = new S3ThematicAssetStore({
      endpoint: "https://s3-silo.internal.local:9100",
      bucket: "den-thematic-assets",
      region: "us-east-1",
      accessKey,
      secretKey,
      fetchImpl: async () => {
        if (mode === "not_found") return new Response("", { status: 404 });
        if (mode === "fail") {
          return new Response(`err ${accessKey} ${secretKey}`, { status: 500 });
        }
        return new Response(
          JSON.stringify({
            schemaVersion: 1,
            bucket: "den-thematic-assets",
            updatedAtIso: "2026-12-12T00:00:00Z",
            assets: [],
          }),
          { status: 200 },
        );
      },
    });

    await store.putManifest({
      schemaVersion: 1,
      bucket: "den-thematic-assets",
      updatedAtIso: "2026-12-12T00:00:00Z",
      assets: [],
    });
    expect(await store.getManifest()).toMatchObject({ bucket: "den-thematic-assets" });
    mode = "not_found";
    expect(await store.getManifest()).toBeNull();
    mode = "fail";
    await expect(store.getManifest()).rejects.toThrow(/HTTP 500/);
    await expect(
      store.putManifest({
        schemaVersion: 1,
        bucket: "den-thematic-assets",
        updatedAtIso: "2026-12-12T00:00:00Z",
        assets: [],
      }),
    ).rejects.toThrow(/HTTP 500/);
    await expect(
      store.putAssetObject({
        key: "themes/vote/fail.png",
        body: Buffer.from("x"),
        contentType: "image/png",
        metadata: {},
      }),
    ).rejects.toThrow(/HTTP 500/);

    let now = 1_000;
    const sleeps: number[] = [];
    const limiter = new PoliteRateLimiter({
      maxRequestsPerMinute: 2,
      minDelayMs: 100,
      nowMs: () => now,
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
    });
    await limiter.waitTurn();
    await limiter.waitTurn();
    await limiter.waitTurn();
    expect(sleeps.some((ms) => ms >= 59_000)).toBe(true);
    expect(parseRetryAfterMs("not-a-number", 250, 1_000)).toBe(250);

    await expect(
      withRateLimitedRetries(
        limiter,
        { maxRetries: 1, baseBackoffMs: 10, sleep: async () => {} },
        async () => new Response("rate limited", { status: 503 }),
        async () => "ok",
      ),
    ).rejects.toThrow(/503/);

    await expect(
      withRateLimitedRetries(
        limiter,
        { maxRetries: 1, baseBackoffMs: 10, sleep: async () => {} },
        async () => new Response("bad request", { status: 400 }),
        async () => "ok",
      ),
    ).rejects.toThrow(/HTTP 400/);

    const logs: Array<Record<string, unknown>> = [];
    const cfg = resolveThematicAssetsConfigFromEnv({
      DEN_ASSETS_S3_BUCKET: "den-thematic-assets",
      DEN_ASSETS_S3_ACCESS_KEY: accessKey,
      DEN_ASSETS_S3_SECRET_KEY: secretKey,
    });
    const service = new ThematicAssetService({
      config: cfg,
      nowIso: () => "2026-12-12T10:00:00Z",
      log: (ev) => logs.push(ev as unknown as Record<string, unknown>),
      store: {
        async putAssetObject() {
          throw new Error(`boom ${secretKey}`);
        },
        async putManifest() {},
        async getManifest() {
          return null;
        },
      },
      adapters: [
        {
          name: "wikimedia",
          async search() {
            return [
              {
                id: "w1",
                source: "wikimedia",
                mediaType: "image",
                title: "Clean EV PNG",
                sourceUrl: "https://commons.wikimedia.org/wiki/File:Clean.png",
                downloadUrl: "https://upload.wikimedia.org/clean.png",
                licence: "CC0 1.0",
                licenceUrl: "https://creativecommons.org/publicdomain/zero/1.0/",
                author: "Author",
                attribution: "Author (CC0)",
                contentType: "image/png",
              },
            ];
          },
          async download() {
            return Buffer.from("png-bytes");
          },
        },
      ],
    });
    const out = await service.ingestTheme({ theme: "ev-charging", limit: 1 });
    expect(out.stored).toHaveLength(0);
    expect(out.rejected[0]!.reason).toBe("store_or_download_failed");
    expect(JSON.stringify(logs)).not.toContain(secretKey);
    expect(JSON.stringify(logs)).toContain("[REDACTED]");
  });

  it("blocks S3/slug path traversal, hardens SigV4 canonical encoding/headers, sorts secret redaction, and deduplicates existing manifests", async () => {
    const baseAccess = ["unit", "secret", "key"].join("-");
    const superSecret = `${baseAccess}-longer-suffix`;
    const redacted = redactAssetSecrets(`leak ${superSecret} and ${baseAccess}`, [
      baseAccess,
      superSecret,
    ]);
    expect(redacted).toBe("leak [REDACTED] and [REDACTED]");

    expect(() =>
      new S3ThematicAssetStore({
        endpoint: "https://s3-silo.internal.local?query=1",
        bucket: "den-thematic-assets",
        region: "us-east-1",
        accessKey: "ak",
        secretKey: "sk",
      }),
    ).toThrow(ThematicAssetConfigError);

    expect(() =>
      new S3ThematicAssetStore({
        endpoint: "https://s3-silo.internal.local",
        bucket: "INVALID_BUCKET",
        region: "us-east-1",
        accessKey: "ak",
        secretKey: "sk",
      }),
    ).toThrow(ThematicAssetConfigError);

    const capturedUrls: string[] = [];
    const capturedHeaders: Array<Record<string, string>> = [];
    const store = new S3ThematicAssetStore({
      endpoint: "https://s3-silo.internal.local:9100",
      bucket: "den-thematic-assets",
      region: "us-east-1",
      accessKey: "access-1234",
      secretKey: "secret-5678",
      nowDate: () => new Date("2026-12-12T10:00:00Z"),
      fetchImpl: async (url, init) => {
        capturedUrls.push(String(url));
        capturedHeaders.push((init?.headers ?? {}) as Record<string, string>);
        return new Response(
          JSON.stringify({
            schemaVersion: 1,
            bucket: "den-thematic-assets",
            updatedAtIso: "2026-12-12T09:00:00Z",
            assets: [
              {
                id: "existing-1",
                source: "wikimedia",
                mediaType: "image",
                theme: "vote",
                objectKey: "themes/vote/wikimedia-existing-1.jpg",
                contentType: "image/jpeg",
                bytes: 10,
                sha256: "abc",
                licence: "CC0 1.0",
                licenceUrl: "https://creativecommons.org/publicdomain/zero/1.0/",
                author: "Existing",
                sourceUrl: "https://commons.wikimedia.org/wiki/File:Existing.jpg",
                attribution: "Existing (CC0)",
                storedAtIso: "2026-12-12T09:00:00Z",
              },
            ],
          }),
          { status: 200, headers: { etag: '"e1"' } },
        );
      },
    });

    for (const badKey of ["", "../etc/passwd", "themes/../escape.png", "/leading/slash.png", "a\\b.png", "a/."]) {
      await expect(
        store.putAssetObject({
          key: badKey,
          body: Buffer.from("x"),
          contentType: "image/png",
          metadata: {},
        }),
      ).rejects.toThrow(ThematicAssetConfigError);
    }

    await expect(
      store.putAssetObject({
        key: "themes/vote/ok.png",
        body: Buffer.from("x"),
        contentType: "image/png\r\nX-Evil: 1",
        metadata: {},
      }),
    ).rejects.toThrow(ThematicAssetConfigError);

    await store.putAssetObject({
      key: "themes/vote/photo (1)'!*.png",
      body: Buffer.from("x"),
      contentType: "image/png",
      metadata: { "!!!": "ignored", author: "A\r\nB" },
    });
    expect(capturedUrls[0]).toContain("photo%20%281%29%27%21%2A.png");
    expect(capturedHeaders[0]!["x-amz-meta-"]).toBeUndefined();
    expect(capturedHeaders[0]!["x-amz-meta-author"]).toBe("A B");

    const cfg = resolveThematicAssetsConfigFromEnv({
      DEN_ASSETS_S3_BUCKET: "den-thematic-assets",
      DEN_ASSETS_BASE_BACKOFF_MS: "200",
      DEN_ASSETS_MAX_BACKOFF_MS: "4000",
    });
    expect(cfg.baseBackoffMs).toBe(200);
    expect(cfg.maxBackoffMs).toBe(4000);

    const svc = new ThematicAssetService({
      config: cfg,
      nowIso: () => "2026-12-12T10:00:00Z",
      store: {
        async putAssetObject(input) {
          return { key: input.key, etag: "e2" };
        },
        async putManifest() {},
        async getManifest() {
          return {
            schemaVersion: 1,
            bucket: "den-thematic-assets",
            updatedAtIso: "2026-12-12T09:00:00Z",
            assets: [
              {
                id: "existing-1",
                source: "wikimedia",
                mediaType: "image",
                theme: "vote",
                objectKey: "themes/vote/wikimedia-existing-1.jpg",
                contentType: "image/jpeg",
                bytes: 10,
                sha256: "abc",
                licence: "CC0 1.0",
                licenceUrl: "https://creativecommons.org/publicdomain/zero/1.0/",
                author: "Existing",
                sourceUrl: "https://commons.wikimedia.org/wiki/File:Existing.jpg",
                attribution: "Existing (CC0)",
                storedAtIso: "2026-12-12T09:00:00Z",
              },
            ],
          };
        },
      },
      adapters: [
        {
          name: "wikimedia",
          async search() {
            return [
              {
                id: "existing-1",
                source: "wikimedia",
                mediaType: "image",
                title: "Duplicate Item",
                sourceUrl: "https://commons.wikimedia.org/wiki/File:Existing.jpg",
                downloadUrl: "https://upload.wikimedia.org/existing.jpg",
                licence: "CC0 1.0",
                licenceUrl: "https://creativecommons.org/publicdomain/zero/1.0/",
                author: "Existing",
                attribution: "Existing (CC0)",
                contentType: "image/jpeg",
              },
            ];
          },
          async download() {
            return Buffer.from("updated-bytes");
          },
        },
      ],
    });
    const dedupOut = await svc.ingestTheme({ theme: "..", limit: 1 });
    expect(dedupOut.theme).toBe("asset");
    expect(dedupOut.manifest.assets).toHaveLength(1);
    expect(dedupOut.manifest.assets[0]!.bytes).toBe(Buffer.from("updated-bytes").length);
  });
});
