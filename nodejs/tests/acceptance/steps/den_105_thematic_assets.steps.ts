import assert from "node:assert/strict";
import { Before, Given, Then, When } from "@cucumber/cucumber";
import {
  ThematicAssetService,
  resolveThematicAssetsConfigFromEnv,
  type AssetSourceAdapter,
  type StoredThematicAsset,
  type ThematicAssetCandidate,
  type ThematicAssetManifest,
  type ThematicAssetObjectStore,
} from "../../../src/services/thematicAssets/index.js";
import { WikimediaCommonsAdapter } from "../../../src/infrastructure/thematicAssets/index.js";

interface Den105World {
  candidates: ThematicAssetCandidate[];
  storedObjects: Map<string, { body: Buffer; contentType: string; metadata: Record<string, string> }>;
  manifests: ThematicAssetManifest[];
  logs: string[];
  attempts: number[];
  delaysMs: number[];
  lastError?: Error;
  storedAssets: StoredThematicAsset[];
}

const state: Den105World = {
  candidates: [],
  storedObjects: new Map(),
  manifests: [],
  logs: [],
  attempts: [],
  delaysMs: [],
  storedAssets: [],
};

Before({ tags: "@DEN-105" }, () => {
  state.candidates = [];
  state.storedObjects.clear();
  state.manifests = [];
  state.logs = [];
  state.attempts = [];
  state.delaysMs = [];
  state.lastError = undefined;
  state.storedAssets = [];
});

function memoryStore(): ThematicAssetObjectStore {
  return {
    async putAssetObject(input) {
      state.storedObjects.set(input.key, {
        body: Buffer.from(input.body),
        contentType: input.contentType,
        metadata: { ...input.metadata },
      });
      return {
        key: input.key,
        etag: "etag-1",
        versionId: "ver-1",
      };
    },
    async putManifest(manifest) {
      state.manifests.push(manifest);
    },
    async getManifest() {
      return state.manifests.at(-1) ?? null;
    },
  };
}

Given("search results with licences CC BY-SA 4.0 and CC BY-NC 2.0", () => {
  state.candidates = [
    {
      id: "commons-1",
      source: "wikimedia",
      mediaType: "image",
      title: "Parliament vote hall EV discussion",
      sourceUrl: "https://commons.wikimedia.org/wiki/File:Vote_hall.jpg",
      downloadUrl: "https://upload.wikimedia.org/vote_hall.jpg",
      licence: "CC BY-SA 4.0",
      licenceUrl: "https://creativecommons.org/licenses/by-sa/4.0/",
      author: "Studio Commons",
      attribution: "Photo by Studio Commons (CC BY-SA 4.0)",
      contentType: "image/jpeg",
      width: 1920,
      height: 1080,
    },
    {
      id: "commons-2",
      source: "wikimedia",
      mediaType: "image",
      title: "Ballot box vote night",
      sourceUrl: "https://commons.wikimedia.org/wiki/File:Ballot_nc.jpg",
      downloadUrl: "https://upload.wikimedia.org/ballot_nc.jpg",
      licence: "CC BY-NC 2.0",
      licenceUrl: "https://creativecommons.org/licenses/by-nc/2.0/",
      author: "Locked Author",
      attribution: "Locked Author (CC BY-NC 2.0)",
      contentType: "image/jpeg",
      width: 1920,
      height: 1080,
    },
  ];
});

When("the scraper runs for theme {string}", async (theme: string) => {
  const adapter: AssetSourceAdapter = {
    name: "wikimedia",
    async search() {
      return state.candidates;
    },
    async download() {
      return Buffer.from("fake-jpeg-bytes");
    },
  };
  const cfg = resolveThematicAssetsConfigFromEnv({
    DEN_ASSETS_S3_BUCKET: "den-thematic-assets",
    DEN_ASSETS_RATE_LIMIT_MIN_DELAY_MS: "0",
  });
  const service = new ThematicAssetService({
    config: cfg,
    store: memoryStore(),
    adapters: [adapter],
    log: (event) => state.logs.push(JSON.stringify(event)),
  });
  const res = await service.ingestTheme({ theme, limit: 10 });
  state.storedAssets = res.stored;
});

Then(
  "only the CC BY-SA asset is stored, with licence, author, source URL and attribution metadata",
  () => {
    assert.equal(state.storedAssets.length, 1);
    const stored = state.storedAssets[0]!;
    assert.equal(stored.licence, "CC BY-SA 4.0");
    assert.equal(stored.author, "Studio Commons");
    assert.equal(stored.sourceUrl, "https://commons.wikimedia.org/wiki/File:Vote_hall.jpg");
    assert.equal(stored.attribution, "Photo by Studio Commons (CC BY-SA 4.0)");

    const meta = state.storedObjects.get(stored.objectKey)?.metadata;
    assert.ok(meta);
    assert.equal(meta.licence, "CC BY-SA 4.0");
    assert.equal(meta.author, "Studio Commons");
    assert.equal(meta.source_url, "https://commons.wikimedia.org/wiki/File:Vote_hall.jpg");
    assert.equal(meta.attribution, "Photo by Studio Commons (CC BY-SA 4.0)");
    assert.equal(state.manifests.at(-1)?.assets.length, 1);
  },
);

Given("Wikimedia returns HTTP 429", () => {
  state.attempts = [];
  state.delaysMs = [];
});

When("the scraper retries", async () => {
  let nowMs = 1_000;
  let callCount = 0;
  const fakeFetch: typeof fetch = async () => {
    callCount += 1;
    state.attempts.push(nowMs);
    if (callCount === 1) {
      return new Response(JSON.stringify({ error: "rate limited" }), {
        status: 429,
        headers: { "Retry-After": "1" },
      });
    }
    return new Response(
      JSON.stringify({
        query: {
          pages: {
            "10": {
              pageid: 10,
              title: "File:Ev_charge_vote.jpg",
              canonicalurl: "https://commons.wikimedia.org/wiki/File:Ev_charge_vote.jpg",
              imageinfo: [
                {
                  url: "https://upload.wikimedia.org/ev_charge_vote.jpg",
                  mime: "image/jpeg",
                  width: 1280,
                  height: 720,
                  extmetadata: {
                    LicenseShortName: { value: "CC BY 4.0" },
                    LicenseUrl: { value: "https://creativecommons.org/licenses/by/4.0/" },
                    Artist: { value: "Open Contributor" },
                    AttributionRequired: { value: "true" },
                  },
                },
              ],
            },
          },
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  const adapter = new WikimediaCommonsAdapter({
    userAgent: "DailyEVNewsTest/1.0",
    maxRequestsPerMinute: 30,
    minDelayMs: 500,
    maxRetries: 2,
    baseBackoffMs: 250,
    fetchImpl: fakeFetch,
    nowMs: () => nowMs,
    sleep: async (ms: number) => {
      state.delaysMs.push(ms);
      nowMs += ms;
    },
  });
  await adapter.search("vote", 5);
});

Then("it backs off and never exceeds the configured request rate", () => {
  assert.equal(state.attempts.length, 2);
  assert.ok(state.delaysMs.length >= 1);
  assert.ok(state.delaysMs[0]! >= 1_000);
  const gap = state.attempts[1]! - state.attempts[0]!;
  assert.ok(gap >= 500, `Expected gap >= 500ms, got ${gap}`);
});

Then("no S3 credential appears in config, logs or the repository", async () => {
  const secretKey = ["bdd", "secret", "val", "den105"].join("-");
  const accessKey = ["bdd", "access", "key", "den105"].join("-");
  const cfg = resolveThematicAssetsConfigFromEnv({
    DEN_ASSETS_S3_BUCKET: "den-thematic-assets",
    DEN_ASSETS_S3_ACCESS_KEY: accessKey,
    DEN_ASSETS_S3_SECRET_KEY: secretKey,
  });
  const serializedConfig = JSON.stringify(cfg.toSafeSummary());
  assert.ok(!serializedConfig.includes(secretKey));
  assert.ok(!serializedConfig.includes(accessKey));

  const logsCollected: string[] = [];
  const service = new ThematicAssetService({
    config: cfg,
    store: {
      async putAssetObject() {
        throw new Error(`s3 auth failed with ${accessKey} / ${secretKey}`);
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
              id: "c1",
              source: "wikimedia",
              mediaType: "image",
              title: "Vote sign",
              sourceUrl: "https://commons.wikimedia.org/wiki/File:Vote.jpg",
              downloadUrl: "https://upload.wikimedia.org/vote.jpg",
              licence: "CC0 1.0",
              licenceUrl: "https://creativecommons.org/publicdomain/zero/1.0/",
              author: "Public Author",
              attribution: "Public Author (CC0 1.0)",
              contentType: "image/jpeg",
            },
          ];
        },
        async download() {
          return Buffer.from("bytes");
        },
      },
    ],
    log: (evt) => logsCollected.push(JSON.stringify(evt)),
  });

  await service.ingestTheme({ theme: "vote", limit: 1 });
  const joinedLogs = logsCollected.join("\n");
  assert.ok(!joinedLogs.includes(secretKey));
  assert.ok(!joinedLogs.includes(accessKey));
});
