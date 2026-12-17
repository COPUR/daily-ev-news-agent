import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import express from "express";
import { chromium } from "playwright";
import AxeBuilder from "@axe-core/playwright";

const screenshotDir = path.resolve("reports/screenshots");

async function launchBrowser() {
  const macChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  if (fs.existsSync(macChrome)) {
    return chromium.launch({ channel: "chrome", headless: true });
  }
  return chromium.launch({ headless: true });
}

function buildMinimalMp4Buffer() {
  // Minimal valid ftyp box so Chromium accepts same-origin video metadata load without error
  const ftyp = Buffer.from([
    0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
    0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
    0x69, 0x73, 0x6f, 0x6d, 0x69, 0x73, 0x6f, 0x32,
  ]);
  return ftyp;
}

async function createFixtureServer() {
  const app = express();
  app.use(express.json());
  const publicDir = path.resolve("public/dashboard");
  app.get("/", (_req, res) => res.redirect(302, "/dashboard/"));
  app.use("/dashboard", express.static(publicDir));

  let stepUpIssuedAt = 0;
  let prepareCalls = 0;
  let approvePostCalls = 0;
  let pipelineRunCalls = 0;
  let xConnected = false;
  let lastUsedAt = null;
  let tokenVersion = 0;
  let pendingState = "";

  const canaryAccessToken = "canary-x-access-never-render-in-ui-991";
  const canaryRefreshToken = "canary-x-refresh-never-render-in-ui-992";

  const cfgState = {
    version: "v1",
    min_sources: 2,
    ollama_model: "qwen3.8:latest",
    require_official_when_available: true,
    tr_grounding_enabled: true,
    forbidden_terms_count: 8,
    voice_mode: "tts",
    poll_hours: 24,
    publisher_mode: "dry-run",
    note: "Sır dışı editöryal profil",
  };

  const stories = [
    {
      id: "story_den_tesla_fsd_1",
      title: "Tesla FSD Supervised Avrupa Onay Takvimi Güncellendi",
      sourceCount: 3,
      trGroundingStatus: "verified",
      anonymityClean: true,
      fiveW1H: {
        who: "Tesla ve Avrupa ulaşım otoriteleri",
        what: "FSD Supervised yazılım sürümü saha testlerini genişletti",
        where: "Hollanda ve AB regülasyon çerçevesi",
        when: "2026-12-07",
        why: "Sürücü destek onay sürecine teknik veri sağlamak",
        how: "Onaylı test filosu ve telemetri raporu ile",
      },
      turkeyContext: "Türkiye için yerel onay tarihi henüz resmiyet kazanmadı; yalnızca küresel takvim aktarılır.",
      citations: [
        { label: "Resmi Duyuru", url: "https://example.org/tesla-fsd-eu" },
        { label: "RDW Takvimi", url: "https://example.org/rdw-notice" },
      ],
      voiceScriptTr: "Tesla, Avrupa test programında FSD Supervised için yeni veri paylaşımı başlattı.",
      voiceDurationSec: 28,
      videoAssetId: "vid_tesla_fsd_1",
      metadataStripped: true,
    },
  ];

  const publishedLedger = [
    {
      id: "pub_dry_1",
      publishedAt: "2026-12-07T07:45:00.000Z",
      title: "Tesla FSD Supervised Avrupa Onay Takvimi",
      state: "dry_run_completed",
      mainText: "Tesla Avrupa test programında FSD Supervised verilerini paylaştı.",
      replyUrl: "https://example.org/tesla-fsd-eu",
      pollSummary: "24 saat anket planlandı (prova)",
      ownPostMetrics: { impressions: 0, likes: 0, replies: 0 },
    },
  ];

  app.get("/api/health", (_req, res) => res.json({ status: "ok", mode: cfgState.publisher_mode }));
  app.get("/api/config/readiness", (_req, res) =>
    res.json({ ready: true, blockers: [], mode: cfgState.publisher_mode }),
  );
  app.get("/api/system/logs/page", (_req, res) => res.json({ items: [], total: 0 }));
  app.get("/api/runs", (_req, res) => res.json({ items: [] }));
  app.get("/api/articles", (_req, res) => res.json({ items: [] }));
  app.get(["/api/stats", "/stats"], (_req, res) => res.json({ articlesTotal: 0, approvedCount: 0, publishedCount: 0 }));
  app.get(["/api/posts/latest", "/posts/latest"], (_req, res) => res.json({ post: null }));
  app.get(["/api/pipeline/runs/page", "/pipeline/runs/page"], (_req, res) => res.json({ items: [], total: 0 }));
  app.get("/api/newsletter/latest", (_req, res) => res.json({ item: null }));
  app.get("/api/sources", (_req, res) => res.json({ items: [] }));
  app.get("/api/secrets", (_req, res) => res.json({ items: [], configuredCount: 0 }));

  app.get("/api/den/config/schema", (_req, res) => res.json(cfgState));
  app.put("/api/den/config/schema", (req, res) => {
    const body = req.body || {};
    const combined = JSON.stringify(body);
    if (/(sk-|bearer\s+|-----begin|oauth_token_secret)/i.test(combined)) {
      return res.status(400).json({ detail: "Secret-like values are rejected in non-secret config", code: "secret_rejected" });
    }
    if (typeof body.note === "string") cfgState.note = body.note;
    if (typeof body.min_sources === "number") cfgState.min_sources = Math.max(2, body.min_sources);
    if (typeof body.voice_mode === "string") cfgState.voice_mode = body.voice_mode;
    return res.json(cfgState);
  });

  app.get("/api/den/pipeline/stories", (_req, res) =>
    res.json({
      stages: [
        { id: "ingest", status: "completed" },
        { id: "5n1k", status: "completed" },
        { id: "script", status: "completed" },
        { id: "tts", status: "completed" },
        { id: "video_qa", status: "completed" },
        { id: "hitl_queue", status: "pending" },
      ],
      stories,
    }),
  );

  app.get("/api/media/video/:assetId", (_req, res) => {
    res.setHeader("Content-Type", "video/mp4");
    res.setHeader("Cache-Control", "no-store");
    res.end(buildMinimalMp4Buffer());
  });

  app.post("/api/den/x-publishing/prepare", (req, res) => {
    prepareCalls += 1;
    const storyId = String(req.body?.storyId || stories[0].id);
    const story = stories.find((s) => s.id === storyId) || stories[0];
    return res.json({
      storyId: story.id,
      status: "pending_approval",
      contentHash: "a".repeat(64),
      mainPostText: `${story.title}. ${story.turkeyContext}`,
      pollOptions: ["Önemli gelişme", "Regülasyon belirleyici", "Türkiye takvimi beklenmeli"],
      replyText: "Doğrulanmış birincil kaynak:",
      sourceUrl: story.citations[0].url,
      mode: "dry-run",
    });
  });

  app.get(["/api/pipeline/preflight", "/pipeline/preflight"], (_req, res) =>
    res.json({ ready: true, checkedAt: "2026-12-07T08:00:00.000Z", checks: [], blockers: [], warnings: [] }),
  );
  app.post(["/api/pipeline/operations/prepare", "/pipeline/operations/prepare"], (_req, res) =>
    res.json({ confirmationPhrase: "START DEN RUN", preflight: { ready: true, checks: [], blockers: [], warnings: [] } }),
  );
  app.post(["/api/pipeline/run/async", "/pipeline/run/async"], (req, res) => {
    if (!req.body?.idempotencyKey || !req.body?.confirmation) {
      return res.status(400).json({ detail: "Missing prepare handshake", code: "pipeline_input_invalid" });
    }
    pipelineRunCalls += 1;
    return res.status(202).json({
      runId: "run_e2e_1",
      status: "queued",
      preflight: { ready: true, checks: [], blockers: [], warnings: [] },
    });
  });
  app.get(["/api/pipeline/runs/run_e2e_1/logs/page", "/pipeline/runs/run_e2e_1/logs/page"], (_req, res) =>
    res.json({ items: [] }),
  );
  app.get(["/api/pipeline/runs/run_e2e_1", "/pipeline/runs/run_e2e_1"], (_req, res) =>
    res.json({
      id: "run_e2e_1",
      status: "success",
      itemsIngested: 2,
      itemsNormalized: 2,
      duplicatesCount: 0,
      selectedCount: 1,
      errorsCount: 0,
    }),
  );
  app.get(["/api/pipeline/runs/run_e2e_1/output", "/pipeline/runs/run_e2e_1/output"], (_req, res) =>
    res.json({ run: { status: "success", summaryJson: {} }, post: null, selectedArticles: [], newsletter: null }),
  );

  app.post("/api/den/x-publishing/approve-and-post-to-x", (_req, res) => {
    if (stepUpIssuedAt === 0) {
      return res.status(403).json({ detail: "Passkey required", code: "passkey_stepup_required" });
    }
    approvePostCalls += 1;
    return res.json({
      status: "dry_run_completed",
      mode: "dry-run",
      publishedId: "pub_dry_1",
      contentHash: "a".repeat(64),
    });
  });

  app.get("/api/den/published", (_req, res) =>
    res.json({
      spend: {
        testUsd: 0,
        testCapUsd: 0.5,
        totalUsd: 0,
        totalCapUsd: 2.8,
        breakerOpen: false,
      },
      items: publishedLedger,
    }),
  );

  app.post("/api/auth/passkeys/step-up", (_req, res) => {
    stepUpIssuedAt = Date.now();
    return res.json({
      ok: true,
      authenticationMethod: "passkey",
      stepUpFreshSeconds: 300,
      expiresAt: new Date(stepUpIssuedAt + 300_000).toISOString(),
    });
  });

  app.get("/api/vault/providers", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json({
      providers: [
        {
          providerId: "x",
          displayName: "X (Twitter)",
          enabled: true,
          stub: false,
          connection: xConnected
            ? {
                provider: "x",
                accountHandle: "@steerF0cus",
                accountExternalId: "1499432969290792966",
                status: "active",
                scopes: ["tweet.read", "tweet.write", "users.read", "media.write", "offline.access"],
                activeTokenVersion: tokenVersion,
                accessTokenExpiresAt: "2026-12-07T10:30:00.000Z",
                lastUsedAt,
              }
            : null,
        },
        ...["youtube", "meta_instagram", "meta_facebook", "linkedin", "tiktok", "threads", "bluesky", "mastodon", "telegram"].map(
          (providerId) => ({
            providerId,
            displayName: providerId,
            enabled: false,
            stub: true,
            connection: null,
          }),
        ),
      ],
    });
  });

  app.post("/api/vault/providers/x/connect", (_req, res) => {
    if (!stepUpIssuedAt) {
      return res.status(403).json({ detail: "Passkey step-up required", code: "passkey_stepup_required" });
    }
    pendingState = "pkce_state_fixture_123456";
    // Return local fixture state without triggering external navigation to x.com
    return res.json({
      providerId: "x",
      state: pendingState,
    });
  });

  app.post("/api/vault/providers/x/refresh", (_req, res) => {
    if (!stepUpIssuedAt) {
      return res.status(403).json({ detail: "Passkey step-up required", code: "passkey_stepup_required" });
    }
    tokenVersion += 1;
    lastUsedAt = "2026-12-07T08:15:00.000Z";
    res.setHeader("Cache-Control", "no-store");
    return res.json({ provider: "x", status: "active", activeTokenVersion: tokenVersion });
  });

  app.post("/api/vault/providers/x/callback", (req, res) => {
    if (!stepUpIssuedAt) {
      return res.status(403).json({ detail: "Passkey step-up required", code: "passkey_stepup_required" });
    }
    if (String(req.body?.state || "") !== pendingState) {
      return res.status(403).json({ detail: "Invalid OAuth state", code: "invalid_oauth_state" });
    }
    xConnected = true;
    tokenVersion += 1;
    lastUsedAt = "2026-12-07T08:10:00.000Z";
    // Internal server holds canaries; API MUST NEVER return them
    void canaryAccessToken;
    void canaryRefreshToken;
    res.setHeader("Cache-Control", "no-store");
    return res.json({
      provider: "x",
      status: "active",
      accountHandle: "@steerF0cus",
      activeTokenVersion: tokenVersion,
      scopes: ["tweet.read", "tweet.write", "users.read", "media.write", "offline.access"],
      accessTokenExpiresAt: "2026-12-07T10:30:00.000Z",
      lastUsedAt,
    });
  });

  app.delete("/api/vault/providers/x/connection", (_req, res) => {
    if (!stepUpIssuedAt) {
      return res.status(403).json({ detail: "Passkey step-up required", code: "passkey_stepup_required" });
    }
    xConnected = false;
    return res.json({ provider: "x", status: "revoked" });
  });

  app.get("/api/vault/audits", (_req, res) =>
    res.json({
      audits: [
        { auditId: "aud_1", seq: 1, action: "connect_complete", provider: "x", outcome: "allow", reasonCode: "ok" },
      ],
    }),
  );

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  return {
    server,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    getCounters: () => ({ prepareCalls, approvePostCalls, pipelineRunCalls }),
    canarySecrets: [canaryAccessToken, canaryRefreshToken],
  };
}

async function run() {
  fs.mkdirSync(screenshotDir, { recursive: true });
  const externalBase = String(process.env.DEN_BASE_URL || process.env.BASE_URL || "").replace(/\/+$/, "");
  const fixture = externalBase ? null : await createFixtureServer();
  const baseUrl = externalBase || fixture.baseUrl;
  const browser = await launchBrowser();

  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send("WebAuthn.enable");
    await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: {
        protocol: "ctap2",
        transport: "internal",
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });

    const pageErrors = [];
    const serverErrors = [];
    const vaultPayloads = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));
    page.on("response", async (res) => {
      if (res.status() >= 500) {
        serverErrors.push(`${res.status()} ${res.url()}`);
      }
      if (res.url().includes("/api/vault/") && res.status() === 200) {
        try {
          vaultPayloads.push(await res.text());
        } catch {
          // ignore
        }
      }
    });

    // S1-nav-and-keyboard
    await page.goto(`${baseUrl}/`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('nav.tab-nav button[data-tab="review"].active');
    const tablist = page.locator('[role="tablist"].workspace-tablist');
    await tablist.waitFor({ state: "visible" });
    const expectedLabels = ["Yapılandırma", "Haber Hattı", "Onay ve Yayın", "Yayınlananlar", "Kasa"];
    for (const label of expectedLabels) {
      await tablist.getByRole("tab", { name: label }).waitFor({ state: "visible" });
    }
    const firstTab = page.locator("#ws-tab-config");
    assert.equal(await firstTab.getAttribute("tabindex"), "0", "First workspace tab must be keyboard-reachable via Tab on load");
    await firstTab.focus();
    await page.keyboard.press("ArrowRight");
    assert.equal(await page.evaluate(() => document.activeElement?.id), "ws-tab-pipeline");
    await page.keyboard.press("Home");
    assert.equal(await page.evaluate(() => document.activeElement?.id), "ws-tab-config");

    // S2-config-secret-guard
    await page.click("#ws-tab-config");
    await page.waitForSelector("#ws-panel-config:not([hidden])");
    assert.equal(await page.isDisabled("#wsCfgDryRunToggle"), true, "Dry-run toggle reflects read-only env mode");
    await page.fill("#wsCfgCustomNote", "sk-live-secret-1234567890");
    await page.click("#wsCfgSaveBtn");
    await page.waitForFunction(() => {
      const el = document.querySelector("#wsCfgStatus");
      return el && /engellendi|reddedildi|secret/i.test(el.textContent || "");
    });

    // S3-pipeline-media-qa
    await page.click("#ws-tab-pipeline");
    await page.waitForSelector("#ws-panel-pipeline:not([hidden])");
    assert.equal(await page.locator("#wsPipelineStepper li.ws-step").count(), 6);
    page.once("dialog", async (dialog) => {
      await dialog.accept("START DEN RUN");
    });
    await Promise.all([
      page.waitForResponse((res) => res.url().includes("/pipeline/run/async") && res.status() === 202),
      page.click("#wsPipelineRunBtn"),
    ]);
    await page.waitForFunction(() => {
      const el = document.querySelector("#wsPipelineStatus");
      return el && /çalıştırıldı|haber yüklendi/i.test(el.textContent || "");
    });
    await page.waitForSelector("#wsPipelineStoryList button");
    if (fixture) {
      assert.equal(fixture.getCounters().pipelineRunCalls >= 1, true, "Hattı Başlat should run prepare + /api/pipeline/run/async");
    }
    await page.locator("#wsPipelineStoryList button").first().click();
    await page.waitForFunction(() => {
      const video = document.querySelector("#wsPipelineVideoPlayer");
      const src = String(video?.getAttribute("src") || "");
      return src.startsWith("blob:") || src.startsWith("/api/media/video/");
    });

    // S4-hitl-prepare-does-not-post-and-approve-dry-run
    await page.click("#ws-tab-hitl");
    await page.waitForSelector("#ws-panel-hitl:not([hidden])");
    await page.click("#wsHitlPrepareBtn");
    await page.waitForFunction(() => {
      const el = document.querySelector("#wsHitlContentHash");
      return el && /[a-f0-9]{64}/i.test(el.textContent || "");
    });
    if (fixture) {
      assert.equal(fixture.getCounters().approvePostCalls, 0, "Prepare must never call approve-and-post-to-x");
    }
    await page.check("#wsHitlConfirmCheckbox");
    await page.click("#wsHitlApprovePublishBtn");
    await page.waitForFunction(() => {
      const el = document.querySelector("#wsHitlStatus");
      return el && /Passkey required|Yayın onayı bekliyor/i.test(el.textContent || "");
    });
    await page.click("#wsHitlUnlockPasskeyBtn");
    await page.waitForFunction(() => {
      const el = document.querySelector("#wsHitlStatus");
      return el && /adım-onayı açıldı/i.test(el.textContent || "");
    });
    await page.click("#wsHitlApprovePublishBtn");
    await page.waitForFunction(() => {
      const el = document.querySelector("#wsHitlStatus");
      return el && /dry_run_completed/i.test(el.textContent || "");
    });
    if (fixture) {
      assert.equal(fixture.getCounters().approvePostCalls, 1, "HITL approve must complete once after step-up");
    }

    // S5-published-ledger-and-spend-breaker
    await page.click("#ws-tab-published");
    await page.waitForSelector("#ws-panel-published:not([hidden])");
    await page.waitForFunction(() => {
      const el = document.querySelector("#wsPublishedList");
      return el && /dry_run_completed|Prova Tamamlandı/i.test(el.textContent || "");
    });
    assert.match(await page.textContent("#wsSpendTestValue") || "", /\$0\.50/);
    assert.match(await page.textContent("#wsSpendTotalValue") || "", /\$2\.80/);

    // S6-vault-stepup-connect-revoke-metadata-only
    await page.click("#ws-tab-vault");
    await page.waitForSelector("#ws-panel-vault:not([hidden])");
    assert.match(await page.textContent("#wsVaultOAuth1Banner") || "", /31 Oca 2027/);
    assert.equal(await page.locator("#wsVaultStubGrid .ws-stub-card").count(), 9);
    await page.click("#wsVaultStepUpBtn");
    await page.waitForFunction(() => {
      const el = document.querySelector("#wsVaultStepUpCountdown");
      return el && /Etkin|sn/i.test(el.textContent || "");
    });
    await page.click("#wsVaultXConnectBtn");
    await page.waitForFunction(() => {
      const el = document.querySelector("#wsVaultXStatusBadge");
      return el && /Bağlı|Aktif/i.test(el.textContent || "");
    });
    await page.click("#wsVaultXRefreshBtn");
    await page.waitForFunction(() => {
      const el = document.querySelector("#wsVaultActionStatus");
      return el && /döndürüldü/i.test(el.textContent || "");
    });
    await page.click("#wsVaultXRevokeBtn");
    await page.waitForFunction(() => {
      const el = document.querySelector("#wsVaultXStatusBadge");
      return el && /Bağlı Değil/i.test(el.textContent || "");
    });
    if (fixture) {
      const domText = await page.evaluate(() => document.body.innerText);
      const storageDump = await page.evaluate(() => JSON.stringify({ ls: localStorage, ss: sessionStorage }));
      for (const secret of fixture.canarySecrets) {
        assert.equal(domText.includes(secret), false, "Secret leaked into DOM");
        assert.equal(storageDump.includes(secret), false, "Secret leaked into storage");
        assert.equal(vaultPayloads.some((p) => p.includes(secret)), false, "Secret leaked in HTTP");
      }
    }

    // S7-responsive-360-and-1280-touch-targets & S8-axe-wcag22aa-light-and-dark
    const viewports = [
      { name: "desktop", width: 1280, height: 800 },
      { name: "mobile", width: 360, height: 780 },
    ];
    for (const vp of viewports) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      for (const theme of ["light", "dark"]) {
        const currentTheme = await page.evaluate(() => document.documentElement.getAttribute("data-theme") || "light");
        if (currentTheme !== theme) {
          await page.click("#themeToggleBtn");
        }
        for (const tabId of ["#ws-tab-config", "#ws-tab-pipeline", "#ws-tab-hitl", "#ws-tab-published", "#ws-tab-vault"]) {
          await page.click(tabId);
          const panelId = await page.getAttribute(tabId, "aria-controls");
          const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
          assert.ok(overflow <= 2, `Horizontal overflow ${overflow}px on ${tabId} @ ${vp.width}px (${theme})`);

          const axeResults = await new AxeBuilder({ page })
            .withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"])
            .include(`#${panelId}`)
            .include("nav.tab-nav")
            .include("header.app-header")
            .analyze();
          const blocking = axeResults.violations.filter((v) => v.impact === "critical" || v.impact === "serious");
          assert.deepEqual(blocking, [], `Axe blocking violations on #${panelId} (${vp.name}/${theme}): ${JSON.stringify(blocking)}`);
        }
        await page.screenshot({ path: path.join(screenshotDir, `den96-${vp.name}-${theme}.png`), fullPage: false });
      }
    }

    assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join("; ")}`);
    assert.deepEqual(serverErrors, [], `Unexpected 5xx responses: ${serverErrors.join("; ")}`);
    console.log("PASS DEN-96 five-screen UI, CDP WebAuthn passkey, responsive 360/1280, dark/light Axe WCAG 2.2 AA.");
  } finally {
    await browser.close();
    if (fixture) {
      await new Promise((resolve) => fixture.server.close(resolve));
    }
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
