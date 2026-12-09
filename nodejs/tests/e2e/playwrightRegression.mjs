import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright";
import AxeBuilder from "@axe-core/playwright";

const baseUrl = String(process.env.BASE_URL || "http://localhost:18000").replace(/\/+$/, "");
const virtualCredFile = path.resolve("artifacts/.passkey-virt.json");
const screenshotDir = path.resolve("reports/screenshots");

if (new URL(baseUrl).port === "8000" && process.env.ALLOW_PASSKEY_TEST_ON_8000 !== "true") {
  throw new Error("Refusing to run Playwright virtual passkey regression against frozen :8000; target http://localhost:18000");
}

function loadOwnerSessionCredentialsForDisposableStack() {
  const credFile = process.env.AUTH_USER_FILE || "";
  if (credFile && fs.existsSync(credFile)) {
    const raw = fs.readFileSync(credFile, "utf8");
    const parsed = {};
    for (const line of raw.split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m) parsed[m[1]] = m[2].replace(/^['"]|['"]$/g, "");
    }
    const user = String(parsed.DEN_OPERATOR_USER || parsed.username || "").trim();
    const pass = String(parsed.DEN_OPERATOR_PASSWORD || parsed.password || "").trim();
    if (user && pass && user.toLowerCase() !== "ali") {
      return { username: user, password: pass };
    }
  }
  const username = String(process.env.INTERNAL_AUTH_USERNAME || "").trim();
  const password = String(process.env.INTERNAL_AUTH_PASSWORD || "").trim();
  if (!username || !password || username.toLowerCase() === "ali") {
    return null;
  }
  return { username, password };
}

async function launchBrowser() {
  const macChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  if (fs.existsSync(macChrome)) {
    return chromium.launch({ channel: "chrome", headless: true });
  }
  return chromium.launch({ headless: true });
}

function fromBase64Url(str) {
  const pad = "=".repeat((4 - (str.length % 4)) % 4);
  return Buffer.from(str.replace(/-/g, "+").replace(/_/g, "/") + pad, "base64");
}

async function run() {
  fs.mkdirSync(screenshotDir, { recursive: true });
  const browser = await launchBrowser();
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();

  const consoleErrors = [];
  const pageErrors = [];
  const serverErrors = [];
  const clientErrors = [];
  const unexpectedCrossOrigin = [];

  page.on("console", (msg) => {
    if (msg.type() === "error") {
      const text = msg.text();
      if (!text.startsWith("Failed to load resource: the server responded with a status of ")) {
        consoleErrors.push(text);
      }
    }
  });
  page.on("pageerror", (err) => pageErrors.push(String(err)));
  page.on("response", (res) => {
    const status = res.status();
    const url = res.url();
    if (status >= 500) {
      serverErrors.push(`${status} ${url}`);
    } else if (status >= 400) {
      const pathname = new URL(url).pathname;
      const isFavicon404 = status === 404 && pathname === "/favicon.ico";
      const isQueuedRunPoll404 = status === 404 && /^\/(?:api\/)?pipeline\/runs\/[0-9a-f-]+$/i.test(pathname);
      const isCooldown409 = status === 409 && pathname.endsWith("/pipeline/operations/prepare");
      if (!isFavicon404 && !isQueuedRunPoll404 && !isCooldown409) {
        clientErrors.push(`${status} ${url}`);
      }
    }
    if (url.startsWith("http") && !url.startsWith(new URL(baseUrl).origin) && !url.includes("data:")) {
      unexpectedCrossOrigin.push(url);
    }
  });

  // Enable real WebAuthn virtual CTAP2 authenticator via Chrome DevTools Protocol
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

  let createdVirtualCredentialId = "";
  let createdVirtualOriginSessionToken = "";

  try {
    // 1. Same-origin root redirect -> /dashboard/
    console.log(`[STEP 1] Navigate to ${baseUrl}/`);
    await page.goto(`${baseUrl}/`, { waitUntil: "networkidle" });
    const landedUrl = new URL(page.url());
    assert.equal(landedUrl.origin, new URL(baseUrl).origin, `Cross-origin hop to ${landedUrl.origin}`);
    assert.equal(landedUrl.pathname, "/dashboard/");
    await page.waitForSelector("#healthBadge", { timeout: 10_000 });
    const healthText = (await page.textContent("#healthBadge")) || "";
    assert.ok(healthText.toLowerCase().includes("ok") || healthText.toLowerCase().includes("healthy"), `Unexpected health badge: ${healthText}`);
    console.log(`[PASS] Same-origin redirect -> ${page.url()} (healthBadge="${healthText.trim()}")`);

    // 2. Passkey registration (authenticated session only — never claim bootstrap) / sign-in in Administration tab
    console.log("[STEP 2] Passkey sign-in in Administration tab");
    await page.click('nav.tab-nav button[data-tab="administration"]');
    await page.waitForSelector("#tab-administration.active");
    await page.waitForFunction(() => {
      const reg = document.getElementById("adminAuthPasskeyRegisterBtn");
      const use = document.getElementById("adminAuthPasskeyBtn");
      return reg && use && (!reg.disabled || !use.disabled);
    }, undefined, { timeout: 10_000 });

    const passkeyStatusRes = await page.evaluate(async () => {
      const r = await fetch("/api/auth/passkeys/status", {
        headers: { "X-Passkey-Origin": window.location.origin },
      });
      return r.json();
    });

    const savedVirtual = fs.existsSync(virtualCredFile)
      ? JSON.parse(fs.readFileSync(virtualCredFile, "utf8"))
      : null;

    if (passkeyStatusRes.configuredCount > 0 && savedVirtual?.credentials?.length) {
      for (const cred of savedVirtual.credentials) {
        await cdp.send("WebAuthn.addCredential", { authenticatorId, credential: cred });
      }
      await page.click("#adminAuthPasskeyBtn");
      await page.waitForFunction(
        () => (document.getElementById("administrationStatus")?.textContent || "").toLowerCase().includes("authenticated"),
        undefined,
        { timeout: 15_000 },
      );
      const { credentials } = await cdp.send("WebAuthn.getCredentials", { authenticatorId });
      if (credentials?.length) {
        fs.writeFileSync(virtualCredFile, JSON.stringify({ rpId: landedUrl.hostname, credentials }, null, 2));
      }
      console.log("[PASS] Signed in with persisted virtual WebAuthn passkey & unlocked session");
    } else {
      // Never claim unauthenticated bootstrap! Authenticate first on disposable stack (or via DEN_ENROLLMENT_CODE)
      // so the test credential is created with bootstrapCredential=false and clearly labeled.
      let bearerToken = "";
      const enrollmentCode = String(process.env.DEN_ENROLLMENT_CODE || "").trim();
      if (enrollmentCode) {
        const redeemRes = await fetch(`${baseUrl}/api/auth/passkeys/enrollment-code/redeem`, {
          method: "POST",
          headers: { "content-type": "application/json", Origin: baseUrl },
          body: JSON.stringify({ code: enrollmentCode }),
        });
        assert.equal(redeemRes.status, 200, `Enrollment code redeem failed: ${redeemRes.status}`);
        const redeemBody = await redeemRes.json();
        bearerToken = String(redeemBody?.token || "");
      } else {
        const ownerCreds = loadOwnerSessionCredentialsForDisposableStack();
        assert.ok(ownerCreds, "Set AUTH_USER_FILE (non-ali disposable stack) or DEN_ENROLLMENT_CODE to enroll Playwright Virtual Test Passkey without claiming bootstrap.");
        const authRes = await fetch(`${baseUrl}/api/authenticate`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(ownerCreds),
        });
        assert.equal(authRes.status, 200, `Disposable stack auth failed: ${authRes.status}`);
        const authBody = await authRes.json();
        bearerToken = String(authBody?.token || "");
      }
      assert.ok(bearerToken, "Missing Bearer token for session-authenticated virtual passkey registration");
      createdVirtualOriginSessionToken = bearerToken;

      const createdId = await page.evaluate(async ({ token }) => {
        const optsRes = await fetch("/api/auth/passkeys/registration/options", {
          method: "POST",
          headers: { "content-type": "application/json", Authorization: `Bearer ${token}` },
          body: "{}",
        });
        if (!optsRes.ok) throw new Error(`registration/options failed: ${optsRes.status}`);
        const ceremony = await optsRes.json();
        const b64ToBytes = (value) => {
          const pad = "=".repeat((4 - (value.length % 4)) % 4);
          const bin = atob(value.replace(/-/g, "+").replace(/_/g, "/") + pad);
          return Uint8Array.from(bin, (c) => c.charCodeAt(0));
        };
        const bytesToB64 = (buf) => {
          const bytes = new Uint8Array(buf);
          let bin = "";
          for (const b of bytes) bin += String.fromCharCode(b);
          return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
        };
        const pk = {
          ...ceremony.options,
          challenge: b64ToBytes(ceremony.options.challenge),
          user: { ...ceremony.options.user, id: b64ToBytes(ceremony.options.user.id) },
          excludeCredentials: (ceremony.options.excludeCredentials || []).map((c) => ({ ...c, id: b64ToBytes(c.id) })),
        };
        const cred = await navigator.credentials.create({ publicKey: pk });
        if (!cred) throw new Error("Virtual authenticator failed to create passkey");
        const serialized = {
          id: cred.id,
          rawId: bytesToB64(cred.rawId),
          type: cred.type,
          response: {
            clientDataJSON: bytesToB64(cred.response.clientDataJSON),
            attestationObject: bytesToB64(cred.response.attestationObject),
            transports: cred.response.getTransports ? cred.response.getTransports() : [],
          },
          clientExtensionResults: cred.getClientExtensionResults(),
        };
        const verifyRes = await fetch("/api/auth/passkeys/registration/verify", {
          method: "POST",
          headers: { "content-type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify({
            challengeId: ceremony.challengeId,
            response: serialized,
            displayName: "Playwright Virtual Test Passkey",
          }),
        });
        if (!verifyRes.ok) throw new Error(`registration/verify failed: ${verifyRes.status}`);
        return serialized.id;
      }, { token: bearerToken });

      createdVirtualCredentialId = String(createdId || "");

      // Logout the bootstrap-free setup token before signing in through the real UI Passkey button
      await fetch(`${baseUrl}/api/logout`, {
        method: "POST",
        headers: { Authorization: `Bearer ${bearerToken}` },
      }).catch(() => null);
      createdVirtualOriginSessionToken = "";

      const { credentials } = await cdp.send("WebAuthn.getCredentials", { authenticatorId });
      if (credentials?.length) {
        fs.mkdirSync(path.dirname(virtualCredFile), { recursive: true });
        fs.writeFileSync(virtualCredFile, JSON.stringify({ rpId: landedUrl.hostname, credentials }, null, 2));
      }

      await page.reload({ waitUntil: "networkidle" });
      await page.click('nav.tab-nav button[data-tab="administration"]');
      await page.waitForSelector("#adminAuthPasskeyBtn:not([disabled])", { timeout: 10_000 });
      await page.click("#adminAuthPasskeyBtn");
      await page.waitForFunction(
        () => (document.getElementById("administrationStatus")?.textContent || "").toLowerCase().includes("authenticated"),
        undefined,
        { timeout: 15_000 },
      );
      console.log("[PASS] Registered Playwright Virtual Test Passkey via authenticated session (non-bootstrap) & signed in via UI");
    }

    // Check Schedules & Runtime sub-steps inside Administration
    await page.click('#tab-administration button[data-admin-step="scheduler"]');
    await page.waitForSelector('#tab-administration [data-admin-panel="scheduler"]:not([hidden])');
    await page.click('#tab-administration button[data-admin-step="runtime"]');
    await page.waitForSelector('#tab-administration [data-admin-panel="runtime"]:not([hidden])');
    console.log("[PASS] Tab 5 (Administration): Access, Schedules, Runtime inspected cleanly");

    // 3. Tab 1: Install wizard
    console.log("[STEP 3] Inspect Install tab & wizard steps");
    await page.click('nav.tab-nav button[data-tab="setup"]');
    await page.waitForSelector("#tab-setup.active");
    for (const step of ["sources", "editorial", "account", "preflight"]) {
      await page.click(`#tab-setup button[data-install-step="${step}"]`);
      await page.waitForSelector(`#tab-setup [data-install-panel="${step}"]:not([hidden])`);
    }
    const xRedirectVal = await page.inputValue("#setupXOAuthRedirectUri");
    const baseParsed = new URL(baseUrl);
    const redirectParsed = xRedirectVal ? new URL(xRedirectVal) : null;
    const validRedirect =
      !redirectParsed
      || redirectParsed.origin === baseParsed.origin
      || (redirectParsed.port === baseParsed.port && redirectParsed.hostname === "127.0.0.1"); // 12f-allow: loopback IP allowed for X OAuth callback on same port
    assert.ok(validRedirect, `Unexpected baked redirect URI: ${xRedirectVal}`);
    console.log("[PASS] Tab 1 (Install): 4-step wizard & dynamic origin verified");

    // 4. Tab 3: Operations + Run Pipeline w/ Confirmation Phrase + Run Trace Modal
    console.log("[STEP 4] Operations tab & Run Pipeline / Run Trace modal");
    await page.click('nav.tab-nav button[data-tab="operations"]');
    await page.waitForSelector("#tab-operations.active");
    await page.waitForSelector("#operationsSummary");

    let promptSeen = false;
    page.on("dialog", async (dialog) => {
      if (dialog.type() === "prompt") {
        promptSeen = true;
        const lines = dialog.message().split("\n\n").map((s) => s.trim()).filter(Boolean);
        const phrase = lines[lines.length - 1] || "";
        await dialog.accept(phrase);
      } else {
        await dialog.accept();
      }
    });

    await page.click("#runPipelineBtn");
    await page.waitForFunction(() => {
      const label = (document.getElementById("pipelineProgressLabel")?.textContent || "").toLowerCase();
      const log = (document.getElementById("pipelineLogStream")?.value || "").toLowerCase();
      return (
        label.includes("completed") ||
        label.includes("pipeline not started") ||
        label.includes("pipeline failed") ||
        log.includes("cooldown") ||
        log.includes("blocked by server policy") ||
        log.includes("accepted pipeline run")
      );
    }, undefined, { timeout: 60_000 });

    const runLabel = await page.textContent("#pipelineProgressLabel");
    const runLog = await page.inputValue("#pipelineLogStream");
    const runMeta = (await page.textContent("#pipelineProgressMeta")) || "";
    const hitPolicyGuard = /cooldown|blocked by server policy|active/i.test(`${runLog}\n${runMeta}`);
    assert.ok(promptSeen || hitPolicyGuard, `Expected confirmation prompt or server policy guard; got label="${runLabel}" meta="${runMeta}" log="${runLog.slice(0, 200)}"`);
    if (promptSeen) {
      // Real 19-source web ingestion can take ~3-4 minutes; wait cleanly up to 5 minutes.
      await page.waitForFunction(() => {
        const label = (document.getElementById("pipelineProgressLabel")?.textContent || "").toLowerCase();
        return label.includes("completed") || label.includes("failed") || label.includes("not started");
      }, undefined, { timeout: 300_000 });
    }
    // PipelineSummaryModal opens asynchronously after fetchRunOutput(runId) once label updates; close it cleanly.
    if (promptSeen) {
      await page.waitForSelector("#pipelineSummaryModal:not(.hidden)", { timeout: 10_000 }).catch(() => null);
    }
    const summaryClose = page.locator("#pipelineSummaryModal:not(.hidden) #pipelineModalClose");
    if (await summaryClose.count()) {
      await summaryClose.click();
      await page.waitForSelector("#pipelineSummaryModal", { state: "hidden", timeout: 5_000 });
    }
    console.log(`[PASS] Tab 3 (Operations): pipeline trigger verified (promptSeen=${promptSeen}, policyGuard=${hitPolicyGuard})`);

    // 5. Tab 4: Debugger wizard
    console.log("[STEP 5] Debugger tab & baseline diagnostics");
    await page.click('nav.tab-nav button[data-tab="debugger"]');
    await page.waitForSelector("#tab-debugger.active");
    await page.click("#debuggerRunBtn");
    await page.waitForFunction(
      () => !(document.getElementById("debuggerChecks")?.textContent || "").includes("Run diagnostics to inspect"),
      undefined,
      { timeout: 15_000 },
    );
    await page.click('#tab-debugger button[data-debug-step="evidence"]');
    await page.click('#tab-debugger button[data-debug-step="remediate"]');
    console.log("[PASS] Tab 4 (Debugger): baseline, evidence, remediation steps verified");

    // 6. Tab 6: Advanced -> Overview (Run Trace Modal), Sources, Logs, Config
    console.log("[STEP 6] Advanced tabs + Run Trace modal");
    const openAdvanced = async (subTab) => {
      const isOpen = await page.locator("details.advanced-nav").evaluate((el) => Boolean(el.open));
      if (!isOpen) {
        await page.click("details.advanced-nav > summary");
      }
      await page.click(`details.advanced-nav button[data-tab="${subTab}"]`);
      await page.waitForSelector(`#tab-${subTab}.active`);
    };

    await openAdvanced("overview");
    await page.waitForLoadState("networkidle");
    await page.waitForSelector("#runsTable button[data-inspect-run]", { timeout: 10_000 });
    await page.locator("#runsTable button[data-inspect-run]").first().click();
    await page.waitForSelector("#runTraceModal:not(.hidden)", { timeout: 10_000 });
    const traceHtml = await page.textContent("#runTraceBody");
    assert.ok(traceHtml && traceHtml.trim().length > 20, "Run Trace modal body unexpectedly empty");
    await page.screenshot({ path: path.join(screenshotDir, "run-trace-modal-desktop.png") });
    await page.click("#runTraceCloseBtn");
    await page.waitForSelector("#runTraceModal", { state: "hidden" });

    for (const subTab of ["sources", "observability", "logs", "config", "news-tr", "newsletter-tr"]) {
      await openAdvanced(subTab);
    }
    const isAdvOpen = await page.locator("details.advanced-nav").evaluate((el) => Boolean(el.open));
    if (isAdvOpen) {
      await page.click("details.advanced-nav > summary");
    }
    console.log("[PASS] Tab 6 (Advanced): Overview/Run Trace Modal + subtabs verified");

    // 7. Tab 2: Review -> Open Newsletter -> Edit & Save Draft -> HITL DRY RUN badge
    console.log("[STEP 7] Review tab -> Newsletter draft edit & Save -> DRY RUN badge");
    await page.click('nav.tab-nav button[data-tab="review"]');
    await page.waitForSelector("#tab-review.active");
    await page.click("#reviewOpenBtn");
    await page.waitForSelector("#tab-newsletter.active");
    await page.waitForSelector("#nlHeadline", { timeout: 15_000 });

    const originalHeadline = await page.inputValue("#nlHeadline");
    const editedHeadline = originalHeadline.includes("[REG]") ? originalHeadline : `${originalHeadline} [REG]`;
    await page.fill("#nlHeadline", editedHeadline);
    await page.click("#nlSave");
    await page.waitForFunction(
      () => (document.getElementById("nlActionResult")?.textContent || "").includes("Draft saved"),
      undefined,
      { timeout: 10_000 },
    );
    // Restore original headline cleanly
    await page.waitForSelector("#nlHeadline", { timeout: 10_000 });
    await page.fill("#nlHeadline", originalHeadline);
    await page.click("#nlSave");
    await page.waitForFunction(
      () => (document.getElementById("nlActionResult")?.textContent || "").includes("Draft saved"),
      undefined,
      { timeout: 10_000 },
    );

    const hitlStatus = (await page.textContent("#nlHitlXStatus")) || "";
    assert.ok(hitlStatus.toUpperCase().includes("DRY RUN"), `Expected visible DRY RUN badge on HITL status, got "${hitlStatus}"`);
    console.log(`[PASS] Tab 2 (Review/Newsletter): draft edit+save restored & HITL badge="${hitlStatus.trim()}"`);

    // 8. Accessibility checks via @axe-core/playwright across primary views
    console.log("[STEP 8] Axe accessibility checks & desktop/mobile responsive baselines");
    const axeViolations = [];
    for (const tab of ["review", "operations", "debugger", "administration", "newsletter"]) {
      if (tab === "newsletter") {
        await page.click('nav.tab-nav button[data-tab="review"]');
        await page.click("#reviewOpenBtn");
      } else {
        await page.click(`nav.tab-nav button[data-tab="${tab}"]`);
      }
      await page.waitForSelector(`#tab-${tab}.active`);
      const results = await new AxeBuilder({ page })
        .include(`#tab-${tab}`)
        .analyze();
      const serious = results.violations.filter((v) => v.impact === "critical" || v.impact === "serious");
      if (serious.length > 0) {
        axeViolations.push({ tab, count: serious.length, rules: serious.map((s) => `${s.id}(${s.impact})`) });
      }
    }
    assert.equal(axeViolations.length, 0, `Critical/Serious Axe accessibility violations found: ${JSON.stringify(axeViolations)}`);
    console.log("[PASS] Axe accessibility: 0 critical/serious violations across primary views");

    // Desktop & Mobile overflow + screenshots
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.click('nav.tab-nav button[data-tab="review"]');
    await page.screenshot({ path: path.join(screenshotDir, "dashboard-review-desktop.png"), fullPage: false });
    const desktopOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(desktopOverflow <= 2, `Desktop horizontal overflow ${desktopOverflow}px > 2px`);

    await page.setViewportSize({ width: 360, height: 780 });
    await page.screenshot({ path: path.join(screenshotDir, "dashboard-review-mobile.png"), fullPage: false });
    const mobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    if (mobileOverflow > 2) {
      const culprits = await page.evaluate(() => {
        const vw = document.documentElement.clientWidth;
        return Array.from(document.querySelectorAll("*")).filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.right > vw + 2;
        }).map((el) => ({ tag: el.tagName, id: el.id, cls: String(el.className || ""), right: Math.round(el.getBoundingClientRect().right), width: Math.round(el.getBoundingClientRect().width) })).slice(0, 10);
      });
      console.error("[OVERFLOW DIAGNOSTIC]", JSON.stringify(culprits));
    }
    assert.ok(mobileOverflow <= 2, `Mobile 360px horizontal overflow ${mobileOverflow}px > 2px`);
    console.log(`[PASS] Responsive overflow check: desktop=${desktopOverflow}px mobile=${mobileOverflow}px`);

    assert.equal(pageErrors.length, 0, `Page errors occurred: ${JSON.stringify(pageErrors)}`);
    assert.equal(consoleErrors.length, 0, `Console errors occurred: ${JSON.stringify(consoleErrors)}`);
    assert.equal(clientErrors.length, 0, `Unexpected 4xx responses observed: ${JSON.stringify(clientErrors)}`);
    assert.equal(serverErrors.length, 0, `5xx responses observed: ${JSON.stringify(serverErrors)}`);
    assert.equal(unexpectedCrossOrigin.length, 0, `Unexpected cross-origin requests: ${JSON.stringify(unexpectedCrossOrigin)}`);

    console.log("\nPLAYWRIGHT 6-TAB + AXE + RESPONSIVE REGRESSION: ALL PASS");
  } finally {
    if (createdVirtualCredentialId && process.env.CLEANUP_VIRTUAL_PASSKEY !== "false") {
      try {
        const ownerCreds = loadOwnerSessionCredentialsForDisposableStack();
        if (ownerCreds) {
          const authRes = await fetch(`${baseUrl}/api/authenticate`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(ownerCreds),
          });
          if (authRes.ok) {
            const authBody = await authRes.json();
            const cleanupToken = String(authBody?.token || "");
            if (cleanupToken) {
              await fetch(`${baseUrl}/api/auth/passkeys/${encodeURIComponent(createdVirtualCredentialId)}`, {
                method: "DELETE",
                headers: { Authorization: `Bearer ${cleanupToken}` },
              });
              await fetch(`${baseUrl}/api/logout`, {
                method: "POST",
                headers: { Authorization: `Bearer ${cleanupToken}` },
              }).catch(() => null);
            }
          }
        }
        if (fs.existsSync(virtualCredFile)) {
          fs.rmSync(virtualCredFile, { force: true });
        }
      } catch {
        // best-effort cleanup
      }
    }
    if (createdVirtualOriginSessionToken) {
      await fetch(`${baseUrl}/api/logout`, {
        method: "POST",
        headers: { Authorization: `Bearer ${createdVirtualOriginSessionToken}` },
      }).catch(() => null);
    }
    await browser.close();
  }
}

run().catch((err) => {
  console.error("PLAYWRIGHT REGRESSION FAILED:", err);
  process.exit(1);
});
