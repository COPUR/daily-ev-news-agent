import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { After, Given, Then, When } from "@cucumber/cucumber";
import { chromium, type Browser, type BrowserContext, type CDPSession, type Page } from "playwright";
import type { DenAcceptanceWorld } from "../support/world.js";

const virtualCredFile = path.resolve("artifacts/.passkey-virt.json");

type UiJourneySession = {
  browser: Browser;
  context: BrowserContext;
  page: Page;
  cdp: CDPSession;
  authenticatorId: string;
  token: string;
  runId: string;
  createdCredentialId: string;
  shouldCleanupCredential: boolean;
};

const uiSessions = new WeakMap<DenAcceptanceWorld, UiJourneySession>();

function getUiSession(world: DenAcceptanceWorld): UiJourneySession {
  const session = uiSessions.get(world);
  assert.ok(session, "Expected active Playwright UI journey session");
  return session;
}

async function launchBrowser(): Promise<Browser> {
  const macChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  if (fs.existsSync(macChrome)) {
    return chromium.launch({ channel: "chrome", headless: true });
  }
  return chromium.launch({ headless: true });
}

async function createUiSession(world: DenAcceptanceWorld): Promise<UiJourneySession> {
  const parsedBase = new URL(world.baseUrl);
  if (parsedBase.port === "8000" && process.env.ALLOW_PASSKEY_TEST_ON_8000 !== "true") {
    throw new Error("Refusing to run WebAuthn UI journey against frozen :8000; target http://localhost:18000");
  }
  const browser = await launchBrowser();
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });

  const session: UiJourneySession = {
    browser,
    context,
    page,
    cdp,
    authenticatorId,
    token: "",
    runId: "",
    createdCredentialId: "",
    shouldCleanupCredential: false,
  };

  page.on("response", async (res) => {
    try {
      const u = new URL(res.url());
      if (u.pathname.endsWith("/auth/passkeys/authentication/verify") && res.ok()) {
        const body = await res.json();
        if (body?.token) {
          session.token = String(body.token);
          world.token = session.token;
        }
      }
    } catch {
      // ignore non-JSON or closed page responses
    }
  });

  page.on("dialog", async (dialog) => {
    if (dialog.type() === "prompt") {
      const lines = dialog.message().split("\n\n").map((s) => s.trim()).filter(Boolean);
      await dialog.accept(lines[lines.length - 1] || "");
    } else {
      await dialog.accept();
    }
  });

  uiSessions.set(world, session);
  return session;
}

After(async function (this: DenAcceptanceWorld) {
  const session = uiSessions.get(this);
  if (!session) return;
  try {
    if (session.shouldCleanupCredential && session.createdCredentialId && session.token) {
      await fetch(`${this.baseUrl}/api/auth/passkeys/${encodeURIComponent(session.createdCredentialId)}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${session.token}`, Origin: this.baseUrl },
      }).catch(() => null);
    }
  } finally {
    await Promise.race([
      session.browser.close().catch(() => null),
      new Promise<void>((resolve) => setTimeout(resolve, 3_000)),
    ]);
    uiSessions.delete(this);
  }
});

async function clickPasskeySignInAndWait(page: Page, session: UiJourneySession, world: DenAcceptanceWorld): Promise<void> {
  await page.waitForSelector("#adminAuthPasskeyBtn:not([disabled])", { timeout: 20_000 });
  const [verifyRes] = await Promise.all([
    page.waitForResponse(
      (res) => res.url().includes("/auth/passkeys/authentication/verify") && res.request().method() === "POST",
      { timeout: 20_000 },
    ),
    page.click("#adminAuthPasskeyBtn"),
  ]);
  const verifyBody = (await verifyRes.json().catch(() => null)) as { token?: string } | null;
  assert.equal(
    verifyRes.status(),
    200,
    `Expected passkey authentication/verify 200, got ${verifyRes.status()}: ${JSON.stringify(verifyBody)}`,
  );
  if (verifyBody?.token) {
    session.token = String(verifyBody.token);
    world.token = session.token;
  }
  await page.waitForFunction(
    () => /^authenticated$/i.test((document.getElementById("administrationStatus")?.textContent || "").trim()),
    undefined,
    { timeout: 20_000 },
  );
}

Given(
  'the "DEN" dashboard is open on the canonical localhost origin',
  { timeout: 60_000 },
  async function (this: DenAcceptanceWorld) {
    const health = await this.api("GET", "/health");
    assert.equal(health.status, 200, `Expected /api/health 200, got ${health.status}`);
    const session = await createUiSession(this);
    await session.page.goto(`${this.baseUrl}/dashboard/`, { waitUntil: "domcontentloaded", timeout: 30_000 });
    assert.equal(new URL(session.page.url()).origin, new URL(this.baseUrl).origin);
    await session.page.waitForFunction(
      () => /ok|healthy/i.test(document.getElementById("healthBadge")?.textContent || ""),
      undefined,
      { timeout: 20_000 },
    );
  },
);

When(
  "the operator signs in to the dashboard using a WebAuthn passkey",
  { timeout: 60_000 },
  async function (this: DenAcceptanceWorld) {
    const session = getUiSession(this);
    const { page, cdp, authenticatorId } = session;
    await page.click('nav.tab-nav button[data-tab="administration"]');
    await page.waitForSelector("#tab-administration.active");

    const statusRes = await fetch(`${this.baseUrl}/api/auth/passkeys/status`, {
      headers: { Origin: this.baseUrl },
    });
    assert.equal(statusRes.status, 200, `Expected /api/auth/passkeys/status 200, got ${statusRes.status}`);
    const statusBody = (await statusRes.json()) as { configuredCount?: number; bootstrapAvailable?: boolean };

    const saved = fs.existsSync(virtualCredFile)
      ? (JSON.parse(fs.readFileSync(virtualCredFile, "utf8")) as { credentials?: Array<Record<string, any>> })
      : null;

    if ((statusBody.configuredCount ?? 0) > 0 && saved?.credentials?.length) {
      for (const cred of saved.credentials) {
        await cdp.send("WebAuthn.addCredential", { authenticatorId, credential: cred as any });
      }
      await clickPasskeySignInAndWait(page, session, this);
      const { credentials } = await cdp.send("WebAuthn.getCredentials", { authenticatorId });
      if (credentials?.length) {
        fs.mkdirSync(path.dirname(virtualCredFile), { recursive: true });
        fs.writeFileSync(virtualCredFile, JSON.stringify({ rpId: new URL(this.baseUrl).hostname, credentials }, null, 2));
      }
    } else if (statusBody.bootstrapAvailable) {
      await page.waitForSelector("#adminAuthPasskeyRegisterBtn:not([disabled])", { timeout: 15_000 });
      await page.click("#adminAuthPasskeyRegisterBtn");
      await clickPasskeySignInAndWait(page, session, this);
      const { credentials } = await cdp.send("WebAuthn.getCredentials", { authenticatorId });
      if (credentials?.length) {
        session.createdCredentialId = String(credentials[0]?.credentialId || "");
        session.shouldCleanupCredential = false;
        fs.mkdirSync(path.dirname(virtualCredFile), { recursive: true });
        fs.writeFileSync(virtualCredFile, JSON.stringify({ rpId: new URL(this.baseUrl).hostname, credentials }, null, 2));
      }
    } else {
      const enrollmentCode = String(process.env.DEN_ENROLLMENT_CODE || "").trim();
      assert.ok(enrollmentCode, "Set DEN_ENROLLMENT_CODE when passkeys are configured without saved virtual credentials");
      const redeemRes = await fetch(`${this.baseUrl}/api/auth/passkeys/enrollment-code/redeem`, {
        method: "POST",
        headers: { "content-type": "application/json", Origin: this.baseUrl },
        body: JSON.stringify({ code: enrollmentCode }),
      });
      assert.equal(redeemRes.status, 200, `Enrollment code redeem failed: ${redeemRes.status}`);
      const redeemBody = (await redeemRes.json()) as { token?: string };
      const setupToken = String(redeemBody?.token || "");
      assert.ok(setupToken, "Missing token from enrollment-code/redeem");

      const createdId = await page.evaluate(async ({ token }) => {
        (globalThis as any).__name ??= (fn: unknown) => fn;
        const optsRes = await fetch("/api/auth/passkeys/registration/options", {
          method: "POST",
          headers: { "content-type": "application/json", Authorization: `Bearer ${token}` },
          body: "{}",
        });
        if (!optsRes.ok) throw new Error(`registration/options failed: ${optsRes.status}`);
        const ceremony = await optsRes.json();
        const b64ToBytes = (value: string) => {
          const pad = "=".repeat((4 - (value.length % 4)) % 4);
          const bin = atob(value.replace(/-/g, "+").replace(/_/g, "/") + pad);
          return Uint8Array.from(bin, (c) => c.charCodeAt(0));
        };
        const bytesToB64 = (buf: ArrayBuffer) => {
          const bytes = new Uint8Array(buf);
          let bin = "";
          for (const b of bytes) bin += String.fromCharCode(b);
          return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
        };
        const pk: PublicKeyCredentialCreationOptions = {
          ...ceremony.options,
          challenge: b64ToBytes(ceremony.options.challenge),
          user: { ...ceremony.options.user, id: b64ToBytes(ceremony.options.user.id) },
          excludeCredentials: (ceremony.options.excludeCredentials || []).map((c: any) => ({ ...c, id: b64ToBytes(c.id) })),
        };
        const cred = (await navigator.credentials.create({ publicKey: pk })) as PublicKeyCredential | null;
        if (!cred) throw new Error("Virtual authenticator failed to create passkey");
        const resp = cred.response as AuthenticatorAttestationResponse;
        const serialized = {
          id: cred.id,
          rawId: bytesToB64(cred.rawId),
          type: cred.type,
          response: {
            clientDataJSON: bytesToB64(resp.clientDataJSON),
            attestationObject: bytesToB64(resp.attestationObject),
            transports: resp.getTransports ? resp.getTransports() : [],
          },
          clientExtensionResults: cred.getClientExtensionResults(),
        };
        const verifyRes = await fetch("/api/auth/passkeys/registration/verify", {
          method: "POST",
          headers: { "content-type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify({
            challengeId: ceremony.challengeId,
            response: serialized,
            displayName: "BDD Virtual Journey Passkey",
          }),
        });
        if (!verifyRes.ok) throw new Error(`registration/verify failed: ${verifyRes.status}`);
        return serialized.id;
      }, { token: setupToken });

      session.createdCredentialId = String(createdId || "");
      session.shouldCleanupCredential = true;
      await fetch(`${this.baseUrl}/api/logout`, {
        method: "POST",
        headers: { Authorization: `Bearer ${setupToken}` },
      }).catch(() => null);

      await page.reload({ waitUntil: "domcontentloaded", timeout: 30_000 });
      await page.click('nav.tab-nav button[data-tab="administration"]');
      await clickPasskeySignInAndWait(page, session, this);
    }

    assert.ok(session.token, "Expected Bearer token after UI passkey sign-in");
    const preflight = await this.api("GET", "/pipeline/preflight", undefined, { auth: true });
    assert.equal(preflight.status, 200, `Expected /api/pipeline/preflight 200, got ${preflight.status}`);
  },
);

When(
  "runs the news collection pipeline in dry-run mode from the Operations tab",
  { timeout: 1_200_000 },
  async function (this: DenAcceptanceWorld) {
    const session = getUiSession(this);
    const { page } = session;

    const previewWaitDeadline = Date.now() + 600_000;
    while (Date.now() < previewWaitDeadline) {
      const preview = await this.api(
        "POST",
        "/pipeline/operations/prepare",
        {
          operation: "trigger",
          idempotencyKey: `ui-journey-check-${Date.now()}`,
          reason: "UI journey cooldown check",
        },
        { auth: true },
      );
      if (preview.status === 200) {
        break;
      }
      if (preview.status !== 409) {
        break;
      }
      await page.waitForTimeout(10_000);
    }

    await page.click('nav.tab-nav button[data-tab="operations"]');
    await page.waitForSelector("#tab-operations.active");
    await page.click("#runPipelineBtn");
    await page.waitForFunction(
      () => {
        const log = document.getElementById("pipelineLogStream")?.value || "";
        const label = document.getElementById("pipelineProgressLabel")?.textContent || "";
        return /Accepted pipeline run: \S+/.test(log) || /pipeline not started|failed/i.test(label);
      },
      undefined,
      { timeout: 90_000 },
    );

    const logText = await page.inputValue("#pipelineLogStream");
    const runMatch = logText.match(/Accepted pipeline run: (\S+)/);
    assert.ok(runMatch?.[1], `Expected accepted pipeline run in #pipelineLogStream, got: ${logText.slice(0, 300)}`);
    session.runId = runMatch[1];

    await page.waitForFunction(
      () => /completed|failed/i.test(document.getElementById("pipelineProgressLabel")?.textContent || ""),
      undefined,
      { timeout: 600_000 },
    );
  },
);

Then(
  "the dashboard shows the completed pipeline run summary with human-readable duration and explicit zero counts",
  { timeout: 60_000 },
  async function (this: DenAcceptanceWorld) {
    const session = getUiSession(this);
    const { page } = session;
    const progressLabel = (await page.textContent("#pipelineProgressLabel")) || "";
    assert.match(progressLabel, /completed/i, `Expected completed pipeline label, got "${progressLabel}"`);

    const runRes = await this.api("GET", `/pipeline/runs/${encodeURIComponent(session.runId)}`, undefined, { auth: true });
    assert.equal(runRes.status, 200, `Expected run detail 200, got ${runRes.status}`);
    assert.equal(Number(runRes.body?.errorsCount ?? 0), 0, `Expected errorsCount=0, got ${JSON.stringify(runRes.body)}`);

    await page.waitForSelector("#pipelineSummaryModal:not(.hidden)", { timeout: 20_000 });
    const kvPairs = await page.evaluate(() => {
      const cells = Array.from(document.querySelectorAll("#pipelineSummaryBody .nl-kv > *"));
      const map: Record<string, string> = {};
      for (let i = 0; i + 1 < cells.length; i += 2) {
        const key = (cells[i]?.textContent || "").trim().toLowerCase();
        const val = (cells[i + 1]?.textContent || "").trim();
        map[key] = val;
      }
      return map;
    });

    assert.ok(kvPairs.duration && /^\d+[hms](\s+\d+[ms])*$/i.test(kvPairs.duration), `Expected human-readable duration, got "${kvPairs.duration}"`);
    for (const key of ["ingested", "normalized", "duplicates", "selected", "errors"]) {
      assert.ok(kvPairs[key] && /^\d+/.test(kvPairs[key]), `Expected explicit numeric value for '${key}', got "${kvPairs[key]}"`);
    }
    assert.equal(kvPairs.errors, "0", `Expected errors="0" in summary modal, got "${kvPairs.errors}"`);

    await page.click("#pipelineModalClose");
    await page.waitForSelector("#pipelineSummaryModal", { state: "hidden", timeout: 10_000 });
  },
);

Then(
  "a newsletter draft with attributed stories is open in the Review workspace with DRY RUN badge and zero live posts",
  { timeout: 60_000 },
  async function (this: DenAcceptanceWorld) {
    const session = getUiSession(this);
    const { page } = session;

    await page.click('nav.tab-nav button[data-tab="review"]');
    await page.waitForSelector("#tab-review.active");
    await page.click("#reviewOpenBtn");
    await page.waitForSelector("#tab-newsletter.active");
    await page.waitForSelector("#nlHeadline", { timeout: 20_000 });

    const headline = (await page.inputValue("#nlHeadline")).trim();
    assert.ok(headline.length > 0, "Expected non-empty newsletter headline");

    const linksText = await page.$$eval("#tab-newsletter a[href^='http'], #tab-newsletter textarea, #tab-newsletter input", (els) =>
      els.map((el: any) => el.href || el.value || "").join("\n"),
    );
    const citations = [...new Set((linksText.match(/https?:\/\/[^\s)"'<>\]]+/g) || []).filter((u) => !/localhost|127\.0\.0\.1/.test(u)))];
    assert.ok(citations.length >= 1, "Expected at least 1 external attributed story link in newsletter draft");

    const hitlBadge = (await page.textContent("#nlHitlXStatus")) || "";
    assert.match(hitlBadge, /DRY RUN/i, `Expected visible DRY RUN badge, got "${hitlBadge}"`);

    const postedRes = await this.api("GET", "/posted-news/page?status=posted&limit=10&offset=0", undefined, { auth: true });
    assert.equal(postedRes.status, 200);
    assert.equal(Number(postedRes.body?.total ?? 0), 0, "Expected zero live X posts in dry-run mode");
  },
);
