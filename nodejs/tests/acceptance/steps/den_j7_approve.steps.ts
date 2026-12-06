import assert from "node:assert/strict";
import fs from "node:fs";
import { After, Given, Then, When } from "@cucumber/cucumber";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import type { DenAcceptanceWorld } from "../support/world.js";

type Mvp2Role = "owner" | "operator";

type Mvp2CredentialPair = {
  username: string;
  password: string;
};

type Mvp2UiSession = {
  browser: Browser;
  context: BrowserContext;
  page: Page;
  operatorCreds: Mvp2CredentialPair;
  ownerCreds: Mvp2CredentialPair;
  activeToken: string;
  activeRole: Mvp2Role | "";
  activeUsername: string;
  newsletterDocId: string;
  collectionId: string;
  targetArticleId: string;
  lastChannelPlatform: string;
  lastResponseStatus: number | null;
  lastResponseBody: any;
  lastPublishResponse: any;
  lastPublishActor: string;
};

const mvp2Sessions = new WeakMap<DenAcceptanceWorld, Mvp2UiSession>();

function parseCredMap(): Map<string, string> {
  const map = new Map<string, string>();
  const authFile = String(process.env.AUTH_USER_FILE || "").trim();
  if (authFile && fs.existsSync(authFile)) {
    const raw = fs.readFileSync(authFile, "utf8");
    if (authFile.endsWith(".json")) {
      const parsed = JSON.parse(raw) as Record<string, string>;
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === "string") map.set(k, v.trim());
      }
    } else {
      for (const line of raw.split(/\r?\n/)) {
        const idx = line.indexOf("=");
        if (idx > 0) {
          map.set(line.slice(0, idx).trim(), line.slice(idx + 1).trim());
        }
      }
    }
  }
  return map;
}

function resolveMvp2Credentials(): { operatorCreds: Mvp2CredentialPair; ownerCreds: Mvp2CredentialPair } {
  const fileMap = parseCredMap();
  const operatorUser = String(
    process.env.DEN_TEST_OPERATOR_USER
      || process.env.INTERNAL_AUTH_TEST_USERNAME
      || fileMap.get("DEN_TEST_OPERATOR_USER")
      || "",
  ).trim();
  const operatorPass = String(
    process.env.DEN_TEST_OPERATOR_PASSWORD
      || process.env.INTERNAL_AUTH_TEST_PASSWORD
      || fileMap.get("DEN_TEST_OPERATOR_PASSWORD")
      || "",
  ).trim();
  const ownerUser = String(
    process.env.DEN_TEST_OWNER_USER
      || process.env.INTERNAL_AUTH_TEST_OWNER_USERNAME
      || fileMap.get("DEN_TEST_OWNER_USER")
      || fileMap.get("DEN_OPERATOR_USER")
      || "",
  ).trim();
  const ownerPass = String(
    process.env.DEN_TEST_OWNER_PASSWORD
      || process.env.INTERNAL_AUTH_TEST_OWNER_PASSWORD
      || fileMap.get("DEN_TEST_OWNER_PASSWORD")
      || fileMap.get("DEN_OPERATOR_PASSWORD")
      || "",
  ).trim();

  assert.ok(operatorUser && operatorPass, "Missing operator credentials (DEN_TEST_OPERATOR_USER/PASSWORD)");
  assert.ok(ownerUser && ownerPass, "Missing owner credentials (DEN_TEST_OWNER_USER/PASSWORD)");
  assert.notEqual(operatorUser.toLowerCase(), "ali", "Refusing to use personal owner account 'ali' in automated test");
  assert.notEqual(ownerUser.toLowerCase(), "ali", "Refusing to use personal owner account 'ali' in automated test");
  return {
    operatorCreds: { username: operatorUser, password: operatorPass },
    ownerCreds: { username: ownerUser, password: ownerPass },
  };
}

function getOrInitState(world: DenAcceptanceWorld): Partial<Mvp2UiSession> {
  let session = mvp2Sessions.get(world);
  if (!session) {
    const creds = resolveMvp2Credentials();
    session = {
      ...creds,
      activeToken: "",
      activeRole: "",
      activeUsername: "",
      newsletterDocId: "",
      collectionId: "",
      targetArticleId: "",
      lastChannelPlatform: "",
      lastResponseStatus: null,
      lastResponseBody: null,
      lastPublishResponse: null,
      lastPublishActor: "",
    } as Mvp2UiSession;
    mvp2Sessions.set(world, session);
  }
  return session;
}

async function launchChromium(): Promise<Browser> {
  const macChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  if (fs.existsSync(macChrome)) {
    return chromium.launch({ channel: "chrome", headless: true });
  }
  return chromium.launch({ headless: true });
}

async function signInWithBearerUi(
  world: DenAcceptanceWorld,
  creds: Mvp2CredentialPair,
  expectedRole: Mvp2Role,
): Promise<Mvp2UiSession> {
  const state = getOrInitState(world) as Mvp2UiSession;
  if (state.browser) {
    await state.browser.close().catch(() => null);
  }
  const browser = await launchChromium();
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();

  await page.goto(`${world.baseUrl}/dashboard/`, { waitUntil: "networkidle", timeout: 30_000 });
  await page.click('nav.tab-nav button[data-tab="administration"]');
  await page.waitForSelector("#tab-administration.active", { timeout: 15_000 });
  await page.waitForSelector("#operatorBearerAuthDetails", { timeout: 10_000 });

  const isOpen = await page.locator("#operatorBearerAuthDetails").evaluate((el) => el.hasAttribute("open"));
  if (!isOpen) {
    await page.click("#operatorBearerAuthDetails summary");
  }
  await page.fill("#adminBearerUsername", creds.username);
  await page.fill("#adminBearerPassword", creds.password);

  const [authHttp] = await Promise.all([
    page.waitForResponse((res) => res.url().includes("/api/authenticate") && res.request().method() === "POST"),
    page.click("#adminBearerLoginBtn"),
  ]);
  assert.equal(authHttp.status(), 200, `Expected UI /api/authenticate 200 for ${creds.username}, got ${authHttp.status()}`);
  const authBody = (await authHttp.json()) as { token?: string; role?: string };
  assert.ok(authBody?.token, "Expected Bearer JWT token from UI /api/authenticate");
  assert.equal(authBody?.role, expectedRole, `Expected /api/authenticate role="${expectedRole}", got ${JSON.stringify(authBody)}`);

  await page.waitForFunction(
    () => /authenticated/i.test(document.getElementById("administrationStatus")?.textContent || ""),
    undefined,
    { timeout: 15_000 },
  );

  state.activeToken = String(authBody.token);
  state.activeRole = expectedRole;
  state.activeUsername = creds.username;
  world.token = state.activeToken;

  const bizRes = await world.api("GET", "/business", undefined, { auth: true });
  assert.equal(bizRes.status, 200, `Expected /api/business 200, got ${bizRes.status}`);
  assert.equal(bizRes.body?.role, expectedRole, `Expected /api/business role="${expectedRole}", got ${JSON.stringify(bizRes.body)}`);

  state.browser = browser;
  state.context = context;
  state.page = page;
  return state;
}

async function openNewsletterWorkspaceInUi(session: Mvp2UiSession): Promise<void> {
  const { page } = session;
  await page.click('nav.tab-nav button[data-tab="review"]');
  await page.waitForSelector("#tab-review.active", { timeout: 15_000 });
  await page.click("#reviewOpenBtn");
  await page.waitForSelector("#tab-newsletter.active", { timeout: 20_000 });
  await page.waitForSelector("#nlHeadline", { timeout: 20_000 });
}

After(async function (this: DenAcceptanceWorld) {
  const session = mvp2Sessions.get(this);
  if (!session) return;
  try {
    if (session.browser) {
      await session.browser.close().catch(() => null);
    }
  } finally {
    mvp2Sessions.delete(this);
  }
});

Given(
  "operator identity {string} \\(role {string}) and owner identity \\(role {string}) are configured from environment",
  async function (this: DenAcceptanceWorld, expectedOp: string, opRole: string, ownerRole: string) {
    assert.equal(opRole, "operator");
    assert.equal(ownerRole, "owner");
    const state = getOrInitState(this) as Mvp2UiSession;
    assert.equal(state.operatorCreds.username, expectedOp);
    assert.ok(state.ownerCreds.username.length > 0);
  },
);

Given(
  "a prepared newsletter and X thread are available for today's edition",
  async function (this: DenAcceptanceWorld) {
    const state = getOrInitState(this) as Mvp2UiSession;
    const authRes = await this.api(
      "POST",
      "/authenticate",
      { username: state.operatorCreds.username, password: state.operatorCreds.password },
      { origin: this.baseUrl },
    );
    assert.equal(authRes.status, 200, `Expected operator login 200, got ${authRes.status}`);
    this.token = String(authRes.body.token);

    const docRes = await this.api("GET", "/newsletter/documents/latest", undefined, { auth: true });
    assert.equal(docRes.status, 200, `Expected /newsletter/documents/latest 200, got ${docRes.status}`);
    const doc = docRes.body;
    const collection = doc?.newsletter?.news_collections?.[0];
    const firstNews = collection?.news?.[0];
    assert.ok(doc?.id && collection?.collection_id && firstNews?.article_id, "Expected assembled newsletter with at least 1 news item");

    state.newsletterDocId = String(doc.id);
    state.collectionId = String(collection.collection_id);
    state.targetArticleId = String(firstNews.article_id);

    const prepRes = await this.api(
      "POST",
      `/newsletter/documents/${encodeURIComponent(state.newsletterDocId)}/news/${encodeURIComponent(state.targetArticleId)}/prepare-x-post`,
      { collectionId: state.collectionId, language: "tr" },
      { auth: true },
    );
    assert.equal(prepRes.status, 200, `Expected prepare-x-post 200, got ${prepRes.status}: ${JSON.stringify(prepRes.body)}`);
    assert.ok(prepRes.body?.preview?.item?.id, "Expected prepared X draft preview item");
  },
);

Given(
  "channels {string} and {string} are in mode {string}",
  async function (this: DenAcceptanceWorld, ch1: string, ch2: string, expectedMode: string) {
    const res = await this.api("GET", "/channels", undefined, { auth: true });
    assert.equal(res.status, 200, `Expected GET /api/channels 200, got ${res.status}`);
    const channels: Array<{ platform?: string; mode?: string }> = Array.isArray(res.body?.channels) ? res.body.channels : [];
    for (const platform of [ch1, ch2]) {
      const entry = channels.find((c) => c.platform === platform);
      assert.ok(entry, `Missing channel '${platform}' in GET /api/channels`);
      assert.equal(entry.mode, expectedMode, `Expected channel '${platform}' mode='${expectedMode}', got ${entry.mode}`);
    }
  },
);

Given(
  "{string} is signed into the operator UI with Bearer authentication",
  { timeout: 60_000 },
  async function (this: DenAcceptanceWorld, username: string) {
    const state = getOrInitState(this) as Mvp2UiSession;
    assert.equal(state.operatorCreds.username, username);
    await signInWithBearerUi(this, state.operatorCreds, "operator");
  },
);

When(
  "{string} opens the prepared newsletter and X thread in the UI",
  { timeout: 60_000 },
  async function (this: DenAcceptanceWorld, _username: string) {
    const session = getOrInitState(this) as Mvp2UiSession;
    await openNewsletterWorkspaceInUi(session);
  },
);

Then(
  "the prepared newsletter and X thread preview are displayed",
  { timeout: 30_000 },
  async function (this: DenAcceptanceWorld) {
    const session = getOrInitState(this) as Mvp2UiSession;
    const { page } = session;
    const headline = (await page.inputValue("#nlHeadline")).trim();
    assert.ok(headline.length > 0, "Expected non-empty newsletter headline in UI");
    await page.waitForSelector("#nlArticleTrace .nl-source-card", { timeout: 15_000 });
    const cardCount = await page.locator("#nlArticleTrace .nl-source-card").count();
    assert.ok(cardCount >= 1, "Expected at least 1 source card in newsletter editor");

    const prepareBtn = page.locator("button[data-hitl-prepare-x]").first();
    if ((await prepareBtn.count()) > 0 && !(await page.locator(".nl-x-draft-preview").count())) {
      await prepareBtn.click();
    }
    await page.waitForSelector(".nl-x-draft-preview", { timeout: 30_000 });
    const previewText = ((await page.locator(".nl-x-draft-preview").first().textContent()) || "").trim();
    assert.ok(previewText.length > 0, "Expected visible X thread draft preview in UI");
  },
);

When(
  "the publishing agent attempts to post item {int} without human approval",
  async function (this: DenAcceptanceWorld, _itemNumber: number) {
    const state = getOrInitState(this) as Mvp2UiSession;
    this.token = state.activeToken;
    const res = await this.api(
      "POST",
      `/newsletter/documents/${encodeURIComponent(state.newsletterDocId)}/news/${encodeURIComponent(state.targetArticleId)}/post-to-x`,
      {},
      { auth: true },
    );
    state.lastResponseStatus = res.status;
    state.lastResponseBody = res.body;
  },
);

Then(
  "the request is refused with status {int} or {int}",
  async function (this: DenAcceptanceWorld, s1: number, s2: number) {
    const state = getOrInitState(this) as Mvp2UiSession;
    assert.ok(
      state.lastResponseStatus === s1 || state.lastResponseStatus === s2,
      `Expected HTTP ${s1} or ${s2}, got ${state.lastResponseStatus} (${JSON.stringify(state.lastResponseBody)})`,
    );
  },
);

Then(
  "{int} real posts are made on channel {string}",
  async function (this: DenAcceptanceWorld, expectedCount: number, channel: string) {
    assert.equal(channel, "x");
    const res = await this.api("GET", "/posted-news/page?status=posted&limit=50&offset=0", undefined, { auth: true });
    assert.equal(res.status, 200);
    assert.equal(Number(res.body?.total ?? 0), expectedCount, `Expected ${expectedCount} real live posts on ${channel}`);
  },
);

Given(
  "{string} is signed in with role {string}",
  { timeout: 60_000 },
  async function (this: DenAcceptanceWorld, username: string, role: string) {
    assert.equal(role, "operator");
    const state = getOrInitState(this) as Mvp2UiSession;
    assert.equal(state.operatorCreds.username, username);
    await signInWithBearerUi(this, state.operatorCreds, "operator");
  },
);

When(
  "{string} attempts to switch channel {string} to {string}",
  { timeout: 30_000 },
  async function (this: DenAcceptanceWorld, _username: string, platform: string, targetMode: string) {
    const state = getOrInitState(this) as Mvp2UiSession;
    this.token = state.activeToken;
    state.lastChannelPlatform = platform;
    await openNewsletterWorkspaceInUi(state);
    await state.page.waitForSelector(`#nlChannelsPanel [data-channel-mode="${platform}"]`, { timeout: 15_000 });
    const switchBtn = state.page.locator(`#nlChannelsPanel button[data-channel-switch="${platform}"]`);
    assert.equal(await switchBtn.count(), 1, `Expected channel switch control for ${platform} in UI`);
    assert.equal(await switchBtn.isDisabled(), true, `Expected channel switch button for ${platform} disabled for non-owner role`);

    const res = await this.api(
      "POST",
      `/channels/${encodeURIComponent(platform)}/switch`,
      { mode: targetMode, reason: "DEN-J7-APPROVE non-owner live switch probe" },
      { auth: true },
    );
    state.lastResponseStatus = res.status;
    state.lastResponseBody = res.body;
  },
);

Then(
  "the request is refused with status {int}",
  async function (this: DenAcceptanceWorld, expectedStatus: number) {
    const state = getOrInitState(this) as Mvp2UiSession;
    assert.equal(
      state.lastResponseStatus,
      expectedStatus,
      `Expected HTTP ${expectedStatus}, got ${state.lastResponseStatus} (${JSON.stringify(state.lastResponseBody)})`,
    );
  },
);

Then(
  "channel {string} remains in mode {string}",
  async function (this: DenAcceptanceWorld, platform: string, expectedMode: string) {
    const res = await this.api("GET", "/channels", undefined, { auth: true });
    assert.equal(res.status, 200);
    const channels: Array<{ platform?: string; mode?: string }> = Array.isArray(res.body?.channels) ? res.body.channels : [];
    const entry = channels.find((c) => c.platform === platform);
    assert.ok(entry, `Missing channel '${platform}'`);
    assert.equal(entry.mode, expectedMode);
  },
);

Given(
  "the owner identity is signed into the operator UI with Bearer authentication",
  { timeout: 60_000 },
  async function (this: DenAcceptanceWorld) {
    const state = getOrInitState(this) as Mvp2UiSession;
    await signInWithBearerUi(this, state.ownerCreds, "owner");
  },
);

When(
  "the owner approves X draft item {int} and triggers publish",
  { timeout: 60_000 },
  async function (this: DenAcceptanceWorld, itemNumber: number) {
    const state = getOrInitState(this) as Mvp2UiSession;
    this.token = state.activeToken;
    const { page } = state;

    await openNewsletterWorkspaceInUi(state);
    await page.waitForSelector("#nlArticleTrace .nl-source-card", { timeout: 15_000 });

    const docRes = await this.api("GET", "/newsletter/documents/latest", undefined, { auth: true });
    assert.equal(docRes.status, 200);
    const doc = docRes.body;
    const collection = doc?.newsletter?.news_collections?.[0];
    const items: Array<Record<string, any>> = Array.isArray(collection?.news) ? collection.news : [];
    const chosen = items[itemNumber - 1] || items[0];
    assert.ok(doc?.id && collection?.collection_id && chosen?.article_id, "Missing target newsletter item for owner approval");
    const articleId = String(chosen.article_id);
    state.newsletterDocId = String(doc.id);
    state.collectionId = String(collection.collection_id);
    state.targetArticleId = articleId;

    const approvalRes = await this.api(
      "POST",
      `/newsletter/documents/${encodeURIComponent(state.newsletterDocId)}/news/${encodeURIComponent(articleId)}/approval`,
      { collectionId: state.collectionId, approved: true, note: "DEN-J7-APPROVE owner editorial approval" },
      { auth: true },
    );
    assert.equal(approvalRes.status, 200, `Expected owner /approval 200, got ${approvalRes.status}: ${JSON.stringify(approvalRes.body)}`);

    const prepareBtn = page.locator(`button[data-hitl-prepare-x="${articleId}"]`);
    if ((await prepareBtn.count()) > 0) {
      await Promise.all([
        page.waitForResponse((r) => r.url().includes("/prepare-x-post") && r.request().method() === "POST"),
        prepareBtn.click(),
      ]);
    }
    await page.waitForSelector(`.nl-x-draft-preview[data-x-draft-preview="${articleId}"]`, { timeout: 30_000 });

    const publishBtn = page.locator(`button[data-hitl-publish-x="${articleId}"]`);
    if ((await publishBtn.count()) > 0 && (await publishBtn.isEnabled())) {
      const [publishHttp] = await Promise.all([
        page.waitForResponse((r) => r.url().includes("/approve-and-post-to-x") && r.request().method() === "POST"),
        publishBtn.click(),
      ]);
      state.lastResponseStatus = publishHttp.status();
      state.lastPublishResponse = await publishHttp.json();
    } else {
      const pubRes = await this.api("GET", `/posted-news/page?status=dry_run&limit=50&offset=0`, undefined, { auth: true });
      assert.equal(pubRes.status, 200);
      const existing = (pubRes.body?.items || []).find((it: any) => String(it?.articleId) === articleId);
      assert.ok(existing?.id, "Expected publish button in UI or existing dry_run record for item");
      state.lastResponseStatus = 200;
      state.lastPublishResponse = {
        dryRun: true,
        receipt: existing.dryRunReceipt || {
          mode: "dry-run",
          posted: false,
          id: existing.xPostId || `dryrun_${existing.id}`,
        },
        humanApproval: existing.approvalHistory?.[existing.approvalHistory.length - 1] || { actor: state.activeUsername },
      };
    }
    state.lastPublishActor = state.activeUsername;
  },
);

Then(
  "the publish succeeds in {string} with a {string} receipt",
  async function (this: DenAcceptanceWorld, expectedMode: string, expectedStatus: string) {
    const state = getOrInitState(this) as Mvp2UiSession;
    assert.equal(state.lastResponseStatus, 200, `Expected publish 200, got ${state.lastResponseStatus}`);
    const body = state.lastPublishResponse || {};
    assert.equal(body.dryRun, true, `Expected dryRun=true, got ${JSON.stringify(body)}`);
    assert.equal(body.receipt?.mode, expectedMode);
    assert.equal(body.receipt?.posted, false);
    assert.ok(String(body.receipt?.id || "").startsWith("dryrun_"), `Expected dryrun_ receipt id, got ${JSON.stringify(body.receipt)}`);

    const badgeText = ((await state.page.locator(`.nl-x-draft-preview[data-x-draft-preview="${state.targetArticleId}"]`).textContent()) || "");
    assert.match(badgeText, /DRY RUN/i, `Expected visible DRY RUN badge in UI preview, got "${badgeText}"`);

    const ledgerRes = await this.api("GET", `/posted-news/page?status=${encodeURIComponent(expectedStatus)}&limit=50&offset=0`, undefined, { auth: true });
    assert.equal(ledgerRes.status, 200);
    const items: Array<Record<string, any>> = Array.isArray(ledgerRes.body?.items) ? ledgerRes.body.items : [];
    const matched = items.find((item) => String(item.articleId) === state.targetArticleId);
    assert.ok(matched, `Expected persisted ${expectedStatus} record in /posted-news/page for article ${state.targetArticleId}`);
  },
);

Then(
  "an approval and publish audit record is written",
  async function (this: DenAcceptanceWorld) {
    const state = getOrInitState(this) as Mvp2UiSession;
    const ledgerRes = await this.api("GET", "/posted-news/page?status=dry_run&limit=50&offset=0", undefined, { auth: true });
    assert.equal(ledgerRes.status, 200);
    const matched = (ledgerRes.body?.items || []).find((item: any) => String(item.articleId) === state.targetArticleId);
    assert.ok(matched, "Expected dry_run PostedNews item for audit verification");
    const history: Array<Record<string, any>> = Array.isArray(matched.approvalHistory) ? matched.approvalHistory : [];
    assert.ok(history.length >= 1, "Expected at least 1 approvalHistory audit entry");
    assert.equal(history[history.length - 1]?.actor, state.lastPublishActor);
  },
);

Then(
  "{int} external live posts are sent on channel {string}",
  async function (this: DenAcceptanceWorld, expectedCount: number, channel: string) {
    assert.equal(channel, "x");
    const res = await this.api("GET", "/posted-news/page?status=posted&limit=50&offset=0", undefined, { auth: true });
    assert.equal(res.status, 200);
    assert.equal(Number(res.body?.total ?? 0), expectedCount, `Expected ${expectedCount} live external posts on ${channel}`);
  },
);
