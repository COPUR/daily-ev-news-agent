import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  ThematicAssetConfigError,
  ThematicAssetService,
  classifyAssetLicence,
  formatCreditsFile,
  isReusableLicence,
  redactAssetSecrets,
  resolveThematicAssetsConfigFromEnv,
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
    const accessKey = "AKIA_TEST_KEY_1234";
    const secretKey = "SUPER_SECRET_S3_VALUE_5678";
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
  });
});
