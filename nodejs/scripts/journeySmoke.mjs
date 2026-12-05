import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";

export function resolveJourneyBaseUrl(env = process.env) {
  const explicit = String(env.BASE_URL || "").trim();
  if (explicit) {
    return explicit.replace(/\/+$/, "");
  }
  const hostPort = String(env.HOST_PORT || "8000").trim() || "8000"; // 12f-allow: smoke fallback when BASE_URL and HOST_PORT are unset
  return `http://localhost:${hostPort}`; // 12f-allow: smoke fallback to local loopback origin
}

export function isAllowedUnauthenticatedSecretsUrl(rawUrl) {
  const value = String(rawUrl || "").trim();
  if (!value) return false;
  if (value.startsWith("/")) {
    return value.split(/[?#]/, 1)[0] === "/system/secrets";
  }
  try {
    return new URL(value).pathname === "/system/secrets";
  } catch {
    return false;
  }
}

export function createJourneyConsoleTracker() {
  const consoleErrors = [];
  const serverErrors = [];
  let pendingSecrets401s = 0;

  return {
    consoleErrors,
    serverErrors,
    recordResponse(status, url) {
      if (status === 401 && isAllowedUnauthenticatedSecretsUrl(url)) {
        pendingSecrets401s += 1;
      }
      if (status >= 500) {
        serverErrors.push(`${status} ${url}`);
      }
    },
    recordConsole(type, text, locationUrl = "") {
      if (type !== "error") return;
      if (/status of 401\b/i.test(text)) {
        if (locationUrl) {
          if (isAllowedUnauthenticatedSecretsUrl(locationUrl)) {
            if (pendingSecrets401s > 0) pendingSecrets401s -= 1;
            return;
          }
        } else if (pendingSecrets401s > 0) {
          pendingSecrets401s -= 1;
          return;
        }
      }
      consoleErrors.push(text);
    },
  };
}

export async function runJourneySmoke(env = process.env) {
  const baseUrl = resolveJourneyBaseUrl(env);
  const expectedOrigin = new URL(baseUrl).origin;
  const targetUrl = `${baseUrl}/dashboard/`;

  const browser = await chromium.launch({ headless: true });
  const pageErrors = [];
  const tracker = createJourneyConsoleTracker();

  try {
    const context = await browser.newContext();
    const page = await context.newPage();

    page.on("pageerror", (error) => {
      pageErrors.push(error?.message || String(error));
    });
    page.on("response", (response) => {
      tracker.recordResponse(response.status(), response.url());
    });
    page.on("console", (msg) => {
      tracker.recordConsole(msg.type(), msg.text(), msg.location()?.url || "");
    });

    const response = await page.goto(targetUrl, {
      waitUntil: "domcontentloaded",
      timeout: 30_000,
    });
    assert.ok(response, "Expected an HTTP response for /dashboard/");
    assert.equal(response.status(), 200, `Expected HTTP 200, got ${response.status()}`);

    const landedOrigin = new URL(page.url()).origin;
    assert.equal(
      landedOrigin,
      expectedOrigin,
      `Expected same-origin URL (${expectedOrigin}), got ${page.url()}`,
    );

    await page.locator("header.app-header h1").waitFor({ state: "visible", timeout: 15_000 });
    const heading = (await page.locator("header.app-header h1").textContent()) || "";
    assert.match(heading, /Daily EV News Agent/i);
    await page.locator("nav.tab-nav").waitFor({ state: "visible", timeout: 15_000 });
    await page.waitForFunction(
      () => /backend:\s*ok/i.test(document.querySelector("#healthBadge")?.textContent || ""),
      null,
      { timeout: 15_000 },
    );

    assert.deepEqual(pageErrors, [], `Unexpected pageerror(s): ${pageErrors.join("; ")}`);
    assert.deepEqual(tracker.serverErrors, [], `Unexpected 5xx response(s): ${tracker.serverErrors.join("; ")}`);
    assert.deepEqual(tracker.consoleErrors, [], `Unexpected console.error(s): ${tracker.consoleErrors.join("; ")}`);

    process.stdout.write(`journeySmoke PASS: ${page.url()} (HTTP 200, same-origin, dashboard rendered)\n`);
  } finally {
    await browser.close();
  }
}

const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntrypoint) {
  runJourneySmoke().catch((error) => {
    process.stderr.write(`journeySmoke FAIL: ${error?.stack || String(error)}\n`);
    process.exit(1);
  });
}
