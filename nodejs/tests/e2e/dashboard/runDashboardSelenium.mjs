import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";

import { Builder, By, logging, until } from "selenium-webdriver";
import chrome from "selenium-webdriver/chrome.js";

import { DashboardPage } from "./DashboardPage.mjs";
import {
  DASHBOARD_SCREENS,
  NATIVE_BOUNDARIES,
  SCRAPER_MANAGEMENT_ACTIONS,
  TURKISH_PUBLISHING_ACTIONS,
} from "./dashboardActionManifest.mjs";
import { startDashboardFixtureServer } from "./fixtureServer.mjs";

const SOURCE_ONE = "64b000000000000000000001";
const SOURCE_TWO = "64b000000000000000000002";

function countRequests(requests, predicate) {
  return requests.filter(predicate).length;
}

async function waitForRequest(driver, requests, predicate, previousCount) {
  await driver.wait(() => countRequests(requests, predicate) > previousCount, 8_000);
}

async function run() {
  const fixture = await startDashboardFixtureServer();
  const options = new chrome.Options();
  if (process.env.DASHBOARD_E2E_HEADED !== "true") options.addArguments("--headless=new");
  options.addArguments("--window-size=1600,1200", "--disable-dev-shm-usage", "--no-sandbox");
  const preferences = new logging.Preferences();
  preferences.setLevel(logging.Type.BROWSER, logging.Level.ALL);

  const driver = await new Builder()
    .forBrowser("chrome")
    .setChromeOptions(options)
    .setLoggingPrefs(preferences)
    .build();
  const page = new DashboardPage(driver);
  const covered = [];
  const publishingCovered = [];

  try {
    await driver.sendDevToolsCommand("Page.addScriptToEvaluateOnNewDocument", {
      source: `
        Object.defineProperty(CredentialsContainer.prototype, "get", {
          configurable: true,
          value: async () => ({
            id: "fixture-passkey",
            rawId: new Uint8Array([1, 2, 3]).buffer,
            type: "public-key",
            response: {},
            toJSON: () => ({
              id: "fixture-passkey",
              rawId: "AQID",
              type: "public-key",
              response: {
                authenticatorData: "AQID",
                clientDataJSON: "AQID",
                signature: "AQID",
                userHandle: null
              }
            })
          })
        });
      `,
    });
    await page.open(fixture.baseUrl);
    await driver.wait(async () => (await page.text("#healthBadge")) === "backend: ok", 10_000);
    await driver.wait(async () => (
      await (await page.element("#internalAuthPasskeyBtn")).isEnabled()
    ) === true, 10_000);
    await driver.executeScript('document.getElementById("internalAuthPasskeyBtn").click();');
    await driver.wait(async () => String(await driver.executeScript(
      'return document.getElementById("internalAuthStatus").textContent;',
    )).includes("Authenticated as fixture-operator"), 10_000);
    await driver.executeScript(`
      window.confirm = () => true;
      window.prompt = (message) => String(message || "").split("\\n\\n").at(-1) || "";
    `);

    const reviewLanding = await page.element("#tab-review");
    const installationLanding = await page.element("#tab-setup");
    const setupBanner = await page.element("#setupBlockingBanner");
    assert.equal(await reviewLanding.isDisplayed(), true, "review should be the default dashboard landing");
    assert.equal(await installationLanding.isDisplayed(), false, "installation should not be the default landing");
    assert.equal(await setupBanner.isDisplayed(), false, "complete BAU settings should not show the setup banner");

    for (const screen of DASHBOARD_SCREENS) {
      await page.openScreen(screen);
    }

    await page.openScreen("news-tr");
    await page.waitForText("#trNewsTable", "Publish on X");
    await page.click('[data-open-tr-publish="variant-tr-e2e"]');
    const prepareXBefore = countRequests(fixture.requests, (item) => item.path.endsWith("/prepare-x-post"));
    await page.click('#trNewsXPublishing [data-compact-hitl-prepare="64a000000000000000000001"]');
    await waitForRequest(driver, fixture.requests, (item) => item.path.endsWith("/prepare-x-post"), prepareXBefore);
    await page.waitForText("#trNewsXPublishing", "Exact text awaiting approval");
    publishingCovered.push("tr-news.prepare-x-draft");

    await page.click('#trNewsXPublishing [data-compact-hitl-confirm="64a000000000000000000001"]');
    const publishXBefore = countRequests(fixture.requests, (item) => item.path.endsWith("/approve-and-post-to-x"));
    await page.click('#trNewsXPublishing [data-compact-hitl-publish="64a000000000000000000001"]');
    await waitForRequest(driver, fixture.requests, (item) => item.path.endsWith("/approve-and-post-to-x"), publishXBefore);
    await page.waitForText("#trNewsXPublishing", "Human approval was recorded");
    publishingCovered.push("tr-news.approve-and-publish-x");

    await page.openScreen("newsletter-tr");
    await page.waitForText("#newsletterTrPreview", "Article-by-article X publishing");
    await page.waitForText("#newsletterTrPreview", "X: posted");
    publishingCovered.push("tr-newsletter.delivery-visibility");

    await page.openScreen("operations");
    await page.click("#scraperImprovementRefreshBtn");
    await page.waitForText("#scraperImprovementRefreshStatus", "Refreshed");
    covered.push("proposal.refresh");

    await page.setValue('[data-proposal-reason="proposal-e2e-approve"]', "Fixture evidence approves bounded implementation");
    const approveBefore = countRequests(fixture.requests, (item) => item.method === "PATCH" && item.path.includes("proposal-e2e-approve"));
    await page.click('[data-proposal-id="proposal-e2e-approve"][data-proposal-decision="approve"]');
    await waitForRequest(driver, fixture.requests, (item) => item.method === "PATCH" && item.path.includes("proposal-e2e-approve"), approveBefore);
    await page.waitForText("#scraperImprovementProposals", "approved_for_sandbox");
    covered.push("proposal.approve");

    await page.setValue('[data-proposal-reason="proposal-e2e-reject"]', "Fixture evidence rejects unsafe implementation");
    const rejectBefore = countRequests(fixture.requests, (item) => item.method === "PATCH" && item.path.includes("proposal-e2e-reject"));
    await page.click('[data-proposal-id="proposal-e2e-reject"][data-proposal-decision="reject"]');
    await waitForRequest(driver, fixture.requests, (item) => item.method === "PATCH" && item.path.includes("proposal-e2e-reject"), rejectBefore);
    await page.waitForText("#scraperImprovementProposals", "rejected");
    covered.push("proposal.reject-after-rerender");

    await driver.executeAsyncScript(`
      const done = arguments[arguments.length - 1];
      fetch('/__e2e__/proposals/visibility', {method:'POST', headers:{'content-type':'application/json'}, body:'{"visible":false}'})
        .then(() => done()).catch((error) => done(String(error)));
    `);
    await page.click("#scraperImprovementRefreshBtn");
    await page.click("[data-open-proposal-trace]");
    const traceModal = await page.element("#runTraceModal");
    await driver.wait(until.elementIsVisible(traceModal), 8_000);
    await page.waitForText("#runTraceBody", "Stage evidence");
    covered.push("proposal.open-latest-trace");
    await page.click("#runTraceCloseBtn");

    const pipelineBefore = countRequests(fixture.requests, (item) => item.path === "/pipeline/run/async");
    await page.click("#runPipelineBtn");
    await page.waitForText("#pipelinePreflightChecklist", "MongoDB authority");
    await waitForRequest(driver, fixture.requests, (item) => item.path === "/pipeline/run/async", pipelineBefore);
    await page.waitForText("#pipelineProgressLabel", "Pipeline completed");
    assert.match(await (await page.element("#pipelineLogStream")).getAttribute("value"), /Cross-check complete/);
    covered.push("pipeline.run");
    await page.click("#pipelineModalClose");
    await page.click("#pipelineHideBtn");

    await page.openScreen("sources");
    await page.click(`[data-source-action="edit"][data-source-id="${SOURCE_ONE}"]`);
    assert.equal(await (await page.element("#sourceIdInput")).getAttribute("value"), SOURCE_ONE);
    covered.push("source.row-edit");

    const priorityBefore = countRequests(fixture.requests, (item) => item.method === "PUT" && item.path === `/sources/${SOURCE_ONE}`);
    await page.click(`[data-source-action="prio-up"][data-source-id="${SOURCE_ONE}"]`);
    await waitForRequest(driver, fixture.requests, (item) => item.method === "PUT" && item.path === `/sources/${SOURCE_ONE}`, priorityBefore);
    covered.push("source.row-priority");

    await page.setValue("#sourceNameInput", "Fixture Updated Source");
    await page.setValue("#sourceConfigInput", '{"listUrls":["https://fixture.example/news"],"sameDomainOnly":true}');
    const previewBefore = countRequests(fixture.requests, (item) => item.path === "/sources/test-scrape");
    await page.click("#sourceTestBtn");
    await waitForRequest(driver, fixture.requests, (item) => item.path === "/sources/test-scrape", previewBefore);
    await page.waitForText("#sourceTestStatus", "Fetched=2 accepted=1 rejected=1");
    covered.push("source.preview-signals");

    const updateBefore = countRequests(fixture.requests, (item) => item.method === "PUT" && item.path === `/sources/${SOURCE_ONE}`);
    await page.click("#sourceSaveBtn");
    await waitForRequest(driver, fixture.requests, (item) => item.method === "PUT" && item.path === `/sources/${SOURCE_ONE}`, updateBefore);
    await page.waitForText("#sourcesTable", "Fixture Updated Source");
    covered.push("source.update");

    await page.setValue("#sourceIdInput", "");
    await page.setValue("#sourceNameInput", "Fixture Created Source");
    const createBefore = countRequests(fixture.requests, (item) => item.method === "POST" && item.path === "/sources");
    await page.click("#sourceSaveBtn");
    await waitForRequest(driver, fixture.requests, (item) => item.method === "POST" && item.path === "/sources", createBefore);
    await page.waitForText("#sourcesTable", "Fixture Created Source");
    covered.push("source.create");

    await page.setValue("#sourceToggleIdInput", SOURCE_TWO);
    const explicitToggleBefore = countRequests(fixture.requests, (item) => item.path === `/sources/${SOURCE_TWO}/toggle`);
    await page.click("#sourceToggleBtn");
    await waitForRequest(driver, fixture.requests, (item) => item.path === `/sources/${SOURCE_TWO}/toggle`, explicitToggleBefore);
    covered.push("source.explicit-toggle");

    const rowToggleBefore = countRequests(fixture.requests, (item) => item.path === `/sources/${SOURCE_ONE}/toggle`);
    await page.click(`[data-source-action="toggle"][data-source-id="${SOURCE_ONE}"]`);
    await waitForRequest(driver, fixture.requests, (item) => item.path === `/sources/${SOURCE_ONE}/toggle`, rowToggleBefore);
    covered.push("source.row-toggle");

    await page.setValue("#sourceDeleteIdInput", SOURCE_TWO);
    const explicitDeleteBefore = countRequests(fixture.requests, (item) => item.method === "DELETE" && item.path === `/sources/${SOURCE_TWO}`);
    await page.click("#sourceDeleteBtn");
    await waitForRequest(driver, fixture.requests, (item) => item.method === "DELETE" && item.path === `/sources/${SOURCE_TWO}`, explicitDeleteBefore);
    covered.push("source.explicit-delete");

    const rowDeleteBefore = countRequests(fixture.requests, (item) => item.method === "DELETE" && item.path === `/sources/${SOURCE_ONE}`);
    await page.click(`[data-source-action="delete"][data-source-id="${SOURCE_ONE}"]`);
    await waitForRequest(driver, fixture.requests, (item) => item.method === "DELETE" && item.path === `/sources/${SOURCE_ONE}`, rowDeleteBefore);
    await page.waitForText("#sourcesTable", "No sources");
    covered.push("source.row-delete");

    assert.deepEqual(new Set(covered), new Set(SCRAPER_MANAGEMENT_ACTIONS));
    assert.deepEqual(new Set(publishingCovered), new Set(TURKISH_PUBLISHING_ACTIONS));
    const browserLogs = await driver.manage().logs().get(logging.Type.BROWSER);
    const severe = browserLogs.filter((entry) => entry.level.value >= logging.Level.SEVERE.value);
    assert.deepEqual(severe.map((entry) => entry.message), []);

    console.log(JSON.stringify({
      status: "passed",
      screens: DASHBOARD_SCREENS.length,
      scraperManagementActions: covered.length,
      turkishPublishingActions: publishingCovered.length,
      nativeBoundariesExcluded: NATIVE_BOUNDARIES,
      capturedApiRequests: fixture.requests.length,
    }, null, 2));
  } catch (error) {
    try {
      console.error("recentFixtureRequests=", JSON.stringify(fixture.requests.slice(-20)));
      console.error("browserLogs=", JSON.stringify(await driver.manage().logs().get(logging.Type.BROWSER)));
    } catch {
      // Preserve the original E2E failure.
    }
    try {
      const screenshot = await driver.takeScreenshot();
      await writeFile("/tmp/daily-ev-dashboard-e2e-failure.png", screenshot, "base64");
      console.error("failureScreenshot=/tmp/daily-ev-dashboard-e2e-failure.png");
    } catch {
      // Preserve the original E2E failure.
    }
    throw error;
  } finally {
    await driver.quit();
    await fixture.close();
  }
}

await run();
