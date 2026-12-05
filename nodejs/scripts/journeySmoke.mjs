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

export async function runJourneySmoke(env = process.env) {
  const baseUrl = resolveJourneyBaseUrl(env);
  const expectedOrigin = new URL(baseUrl).origin;
  const targetUrl = `${baseUrl}/dashboard/`;

  const browser = await chromium.launch({ headless: true });
  const pageErrors = [];
  const consoleErrors = [];
  const serverErrors = [];
  let sawUnauthenticatedSecrets401 = false;

  try {
    const context = await browser.newContext();
    const page = await context.newPage();

    page.on("pageerror", (error) => {
      pageErrors.push(error?.message || String(error));
    });
    page.on("response", (response) => {
      const status = response.status();
      const url = response.url();
      if (status === 401 && url.includes("/system/secrets")) {
        sawUnauthenticatedSecrets401 = true;
      }
      if (status >= 500) {
        serverErrors.push(`${status} ${url}`);
      }
    });
    page.on("console", (msg) => {
      if (msg.type() !== "error") return;
      const text = msg.text();
      if (sawUnauthenticatedSecrets401 && /status of 401\b/i.test(text)) {
        return;
      }
      consoleErrors.push(text);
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
    assert.deepEqual(serverErrors, [], `Unexpected 5xx response(s): ${serverErrors.join("; ")}`);
    assert.deepEqual(consoleErrors, [], `Unexpected console.error(s): ${consoleErrors.join("; ")}`);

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
