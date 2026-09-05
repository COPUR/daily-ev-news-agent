#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const collectionPath = path.join(root, "postman", "EPDK_Production_Read_Only.postman_collection.json");
const adapterPath = path.join(root, "nodejs", "src", "infrastructure", "http", "epdkStationHttpAdapter.ts");
const networkPolicyPath = path.join(root, "nodejs", "src", "infrastructure", "http", "epdkNetworkPolicy.ts");
const privacyPath = path.join(root, "nodejs", "src", "infrastructure", "http", "epdkRequestPrivacy.ts");
const routesPath = path.join(root, "nodejs", "src", "routes", "epdkStations.ts");
const serializerPath = path.join(root, "nodejs", "src", "services", "epdkStations", "uiSerializers.ts");
const serverPath = path.join(root, "nodejs", "src", "server.ts");
const httpRequestPolicyPath = path.join(root, "nodejs", "src", "security", "httpRequestPolicy.ts");
const securityAnalysisPath = path.join(root, "docs", "EPDK_STATION_API_SECURITY_ANALYSIS.md");
const officialBaseUrl = "https://sarjtr.epdk.gov.tr/sarjet/api";

const errors = [];
for (const requiredPath of [collectionPath, adapterPath, networkPolicyPath, privacyPath, routesPath, serializerPath, serverPath, httpRequestPolicyPath, securityAnalysisPath]) {
  if (!fs.existsSync(requiredPath)) errors.push(`Required EPDK security artifact is missing: ${path.relative(root, requiredPath)}`);
}
if (errors.length) finish();

const collectionSource = fs.readFileSync(collectionPath, "utf8");
const collection = JSON.parse(collectionSource);
const collectionBaseUrl = collection.variable?.find((entry) => entry.key === "baseUrl")?.value;
if (collectionBaseUrl !== officialBaseUrl) errors.push(`Postman baseUrl must be exactly ${officialBaseUrl}`);
if (collection.auth?.type !== "noauth") errors.push("Postman collection must remain credential-free (noauth).");
const protocolPolicy = collection.protocolProfileBehavior ?? {};
if (protocolPolicy.strictSSL !== true) errors.push("Postman strictSSL must remain enabled.");
if (protocolPolicy.followRedirects !== false || protocolPolicy.maxRedirects !== 0) errors.push("Postman redirects must remain disabled.");
if (protocolPolicy.disableCookies !== true) errors.push("Postman cookie jar must remain disabled.");
if (protocolPolicy.insecureHTTPParser !== false) errors.push("Postman insecure HTTP parser must remain disabled.");

function flattenItems(items, output = []) {
  for (const item of items ?? []) {
    if (item.request) output.push(item);
    flattenItems(item.item, output);
  }
  return output;
}

const requests = flattenItems(collection.item);
const urls = requests.map(({ request }) => typeof request.url === "string" ? request.url : request.url?.raw ?? "");
for (let index = 0; index < requests.length; index += 1) {
  const { name, request } = requests[index];
  if (request.method !== "GET") errors.push(`Postman request is not read-only: ${name} (${request.method})`);
  if (!urls[index].startsWith("{{baseUrl}}/")) errors.push(`Postman request escapes the fixed base URL: ${name}`);
  if (request.auth && request.auth.type !== "noauth") errors.push(`Postman request defines authentication: ${name}`);
}

const requiredRequestFragments = [
  "/stations", "/stations/id/", "/stations/search/", "/stationsmobile/search/",
  "/stations/getMinMaxPrice/", "/brands", "/cities/list", "/districts/list/id/",
];
for (const fragment of requiredRequestFragments) {
  if (!urls.some((url) => url.includes(fragment))) errors.push(`Postman endpoint is missing: ${fragment}`);
}

const postmanScripts = JSON.stringify(collection.event ?? []) + JSON.stringify(requests.map((item) => item.event ?? []));
for (const required of ["pm.request.method !== 'GET'", "configuredBaseUrl !== expectedBaseUrl", "application/json", "10 * 1024 * 1024"]) {
  if (!postmanScripts.includes(required)) errors.push(`Postman security assertion is missing: ${required}`);
}
for (const forbidden of [/rejectUnauthorized\s*[:=]\s*false/i, /NODE_TLS_REJECT_UNAUTHORIZED/i, /ssl certificate verification.{0,20}(?:off|false|disable)/i, /-----BEGIN (?:RSA )?PRIVATE KEY-----/]) {
  if (forbidden.test(collectionSource)) errors.push(`Postman collection contains a forbidden TLS/secret pattern: ${forbidden}`);
}

const adapterSource = fs.readFileSync(adapterPath, "utf8");
for (const required of [
  'const OFFICIAL_HOST = "sarjtr.epdk.gov.tr"', 'const OFFICIAL_PATH = "/sarjet/api"',
  "maxRedirects: 0", "proxy: false", 'minVersion: "TLSv1.2"', "rejectUnauthorized: true",
  "maxContentLength: MAX_RESPONSE_BYTES", "maxTotalSockets: 4", "MAX_CACHE_ENTRIES = 512", "publicOnlyLookup", "non-JSON content type",
]) {
  if (!adapterSource.includes(required)) errors.push(`Outbound adapter control is missing: ${required}`);
}
for (const forbidden of [/rejectUnauthorized\s*:\s*false/, /NODE_TLS_REJECT_UNAUTHORIZED/, /https?:\/\/[^"']+\$\{/]) {
  if (forbidden.test(adapterSource)) errors.push(`Outbound adapter contains a forbidden pattern: ${forbidden}`);
}

const routeSource = fs.readFileSync(routesPath, "utf8");
if (/router\.(?:post|put|patch|delete)\s*\(/.test(routeSource)) errors.push("EPDK local routes must remain GET-only.");
const networkPolicySource = fs.readFileSync(networkPolicyPath, "utf8");
for (const required of ["isPublicIpAddress", "EPDK_DNS_ADDRESS_BLOCKED", "LookupFunction"]) {
  if (!networkPolicySource.includes(required)) errors.push(`DNS security control is missing: ${required}`);
}
const privacySource = fs.readFileSync(privacyPath, "utf8");
for (const key of ["latitude", "longitude", "filter", "at"]) {
  if (!privacySource.includes(`"${key}"`)) errors.push(`EPDK log redaction is missing: ${key}`);
}
const serializerSource = fs.readFileSync(serializerPath, "utf8");
for (const required of ["safeExternalHttpUrl", '"http:"', '"https:"', "parsed.username", "parsed.password"]) {
  if (!serializerSource.includes(required)) errors.push(`UI URL guard is missing: ${required}`);
}
const serverSource = fs.readFileSync(serverPath, "utf8");
for (const required of ["redactEpdkRequestQuery", "requiresNoStoreResponse", '"Cache-Control", "no-store"']) {
  if (!serverSource.includes(required)) errors.push(`EPDK HTTP privacy control is missing: ${required}`);
}
const httpRequestPolicySource = fs.readFileSync(httpRequestPolicyPath, "utf8");
for (const required of ['pathname.startsWith("/api/")', 'path === "/epdk"', 'path.startsWith("/epdk/")']) {
  if (!httpRequestPolicySource.includes(required)) errors.push(`EPDK compatibility no-store policy is missing: ${required}`);
}

finish();

function finish() {
  if (errors.length) {
    console.error("EPDK integration security guardrail check failed:");
    for (const error of errors) console.error(`- ${error}`);
    process.exit(1);
  }
  console.log(JSON.stringify({
    productionBaseUrl: officialBaseUrl,
    postmanRequests: requests.length,
    allowedMethods: ["GET"],
    tlsMinimum: "1.2",
    redirects: "disabled",
    environmentProxy: "disabled",
    productionDns: "public-addresses-only",
    responseLimitBytes: 10_000_000,
    locationLogRedaction: true,
    dummyProductionCertificate: false,
  }, null, 2));
  console.log("EPDK integration security guardrail check passed.");
}
