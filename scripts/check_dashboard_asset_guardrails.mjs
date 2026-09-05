#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const htmlPath = path.join(root, "nodejs", "public", "dashboard", "index.html");
const serverPath = path.join(root, "nodejs", "src", "server.ts");
const assetRoutePath = path.join(root, "nodejs", "src", "infrastructure", "http", "dashboardVendorAssets.ts");
const packagePath = path.join(root, "nodejs", "package.json");
const lockPath = path.join(root, "nodejs", "package-lock.json");

const html = fs.readFileSync(htmlPath, "utf8");
const serverSource = fs.readFileSync(serverPath, "utf8");
const assetRouteSource = fs.readFileSync(assetRoutePath, "utf8");
const packageJson = JSON.parse(fs.readFileSync(packagePath, "utf8"));
const lockJson = JSON.parse(fs.readFileSync(lockPath, "utf8"));
const errors = [];

const chartVersion = String(packageJson.dependencies?.["chart.js"] || "");
if (!/^\d+\.\d+\.\d+$/.test(chartVersion)) {
  errors.push("chart.js must be an exact production dependency version");
}
if (lockJson.packages?.[""]?.dependencies?.["chart.js"] !== chartVersion) {
  errors.push("package-lock root dependency must match the exact chart.js version");
}
if (lockJson.packages?.["node_modules/chart.js"]?.version !== chartVersion) {
  errors.push("package-lock chart.js package version must match package.json");
}

const expectedChartSource = `./vendor/chart-${chartVersion}.umd.js`;
const allowedSources = new Set([expectedChartSource, "./app.js"]);
const scriptTags = [...html.matchAll(/<script\b[^>]*>/gi)].map((match) => match[0]);
const discoveredSources = [];
for (const tag of scriptTags) {
  const sourceMatch = tag.match(/\bsrc\s*=\s*["']([^"']+)["']/i);
  if (!sourceMatch) {
    errors.push("dashboard inline script tags are not allowed");
    continue;
  }
  const source = sourceMatch[1];
  discoveredSources.push(source);
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(source)) {
    errors.push(`dashboard external script source is not allowed: ${source}`);
  } else if (!allowedSources.has(source)) {
    errors.push(`dashboard script source is outside the reviewed allowlist: ${source}`);
  }
}
if (!discoveredSources.includes(expectedChartSource)) {
  errors.push("dashboard must load its locked same-origin Chart.js asset");
}
if (/cdn\.jsdelivr\.net/i.test(html) || /cdn\.jsdelivr\.net/i.test(serverSource)) {
  errors.push("jsDelivr must not appear in dashboard HTML or CSP");
}
if (!assetRouteSource.includes(`DASHBOARD_CHART_JS_VERSION = "${chartVersion}"`)) {
  errors.push("dashboard Chart.js route version must match the locked dependency");
}
if (/express\.static\([^\n]*node_modules/i.test(serverSource + assetRouteSource)) {
  errors.push("node_modules must never be exposed through express.static");
}

if (errors.length > 0) {
  process.stderr.write("Dashboard asset guardrail check failed:\n");
  for (const error of errors) process.stderr.write(`- ${error}\n`);
  process.exit(1);
}

process.stdout.write(`${JSON.stringify({
  chartVersion,
  scriptSources: discoveredSources,
  externalScriptCount: 0,
  nodeModulesStaticMount: false,
}, null, 2)}\n`);
process.stdout.write("Dashboard asset guardrail check passed.\n");
