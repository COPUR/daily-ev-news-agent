import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { After, AfterAll, Before, BeforeAll, setDefaultTimeout, setWorldConstructor, World, type IWorldOptions } from "@cucumber/cucumber";
import { fetchWithBddTimeout, resolveBddTimeouts } from "./timeouts.js";

const bddTimeouts = resolveBddTimeouts(process.env);
setDefaultTimeout(bddTimeouts.stepTimeoutMs);

const FROZEN_SKIP_TAGS = new Set([
  "@adm-prelim",
  "@adm-a",
  "@adm-b",
  "@adm-c",
  "@adm-d",
  "@adm-e",
  "@adm-h",
  "@gap",
]);

export type AcceptanceCredentials = {
  user: string;
  pass: string;
};

export function loadAcceptanceCredentials(): AcceptanceCredentials {
  const envUser = String(process.env.DEN_TEST_OPERATOR_USER || process.env.INTERNAL_AUTH_TEST_USERNAME || process.env.DEN_OPERATOR_USER || "").trim();
  const envPass = String(process.env.DEN_TEST_OPERATOR_PASSWORD || process.env.INTERNAL_AUTH_TEST_PASSWORD || process.env.DEN_OPERATOR_PASSWORD || "").trim();
  if (envUser && envPass) {
    if (envUser.toLowerCase() === "ali") {
      throw new Error("Refusing to run BDD acceptance as owner 'ali'; configure DEN_TEST_OPERATOR_USER");
    }
    return { user: envUser, pass: envPass };
  }
  const authFile = String(process.env.AUTH_USER_FILE || "").trim();
  if (!authFile) {
    throw new Error("Set AUTH_USER_FILE (or DEN_TEST_OPERATOR_USER + DEN_TEST_OPERATOR_PASSWORD) for BDD execution.");
  }
  const raw = fs.readFileSync(authFile, "utf8");
  if (authFile.endsWith(".json")) {
    const parsed = JSON.parse(raw) as { user?: string; pass?: string };
    assert.ok(parsed.user && parsed.pass, `Invalid JSON credentials in ${authFile}`);
    assert.notEqual(parsed.user.toLowerCase(), "ali", "Refusing to run BDD acceptance as owner 'ali'");
    return { user: parsed.user, pass: parsed.pass };
  }
  const map = new Map<string, string>();
  for (const line of raw.split(/\r?\n/)) {
    const idx = line.indexOf("=");
    if (idx > 0) {
      map.set(line.slice(0, idx).trim(), line.slice(idx + 1).trim());
    }
  }
  const user = map.get("DEN_TEST_OPERATOR_USER") || map.get("DEN_OPERATOR_USER") || "";
  const pass = map.get("DEN_TEST_OPERATOR_PASSWORD") || map.get("DEN_OPERATOR_PASSWORD") || "";
  assert.ok(user && pass, `Missing DEN_TEST_OPERATOR_USER/DEN_TEST_OPERATOR_PASSWORD in ${authFile}`);
  assert.notEqual(user.toLowerCase(), "ali", "Refusing to run BDD acceptance as owner 'ali'");
  return { user, pass };
}

let sharedLocalTargetServer: http.Server | null = null;
let sharedLocalTargetBaseUrl = "";
let sharedRobotsTxtHits: string[] = [];
let sharedRobotHits: string[] = [];
let sharedUnavailableHits: string[] = [];
let sharedRssHits: string[] = [];
let sharedSessionToken: string | null = null;

BeforeAll(async () => {
  fs.mkdirSync(path.resolve(process.cwd(), "reports"), { recursive: true });
  sharedLocalTargetServer = http.createServer((req, res) => {
    const urlPath = String(req.url || "/");
    if (urlPath === "/robots.txt") {
      sharedRobotsTxtHits.push(urlPath);
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end("User-agent: *\nDisallow: /private\n");
      return;
    }
    if (urlPath.startsWith("/private")) {
      sharedRobotHits.push(urlPath);
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<html><body><a href='/private/secret'>Secret</a></body></html>");
      return;
    }
    if (urlPath === "/unavailable") {
      sharedUnavailableHits.push(urlPath);
      res.writeHead(503, { "content-type": "text/plain; charset=utf-8" });
      res.end("Service Unavailable");
      return;
    }
    if (urlPath === "/rss.xml") {
      sharedRssHits.push(urlPath);
      res.writeHead(200, { "content-type": "application/rss+xml; charset=utf-8" });
      res.end(`<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>EV Feed</title><item><title>BYD Solid State Trial</title><link>${sharedLocalTargetBaseUrl}/public/story-1</link><pubDate>${new Date().toUTCString()}</pubDate><description>Battery milestone.</description></item></channel></rss>`);
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<html><body><article><a href="/private/secret">Private</a><a href="/public/story-1">Public Story</a></article></body></html>`);
  });
  await new Promise<void>((resolve) => {
    sharedLocalTargetServer!.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = sharedLocalTargetServer.address() as AddressInfo;
  sharedLocalTargetBaseUrl = `http://127.0.0.1:${addr.port}`;
});

AfterAll(async () => {
  if (sharedLocalTargetServer) {
    await new Promise<void>((resolve, reject) => {
      sharedLocalTargetServer!.close((err) => (err ? reject(err) : resolve()));
    });
    sharedLocalTargetServer = null;
  }
});

export class DenAcceptanceWorld extends World {
  baseUrl: string;
  token: string | null = null;
  lastStatus: number | null = null;
  lastBody: unknown = null;
  latestRun: Record<string, any> | null = null;
  robotsScrapeResult: Record<string, any> | null = null;
  fallbackScrapeResult: Record<string, any> | null = null;
  latestTrace: Record<string, any> | null = null;
  latestNewsletter: Record<string, any> | null = null;
  preparedXDrafts: Array<Record<string, any>> = [];
  robotsCheckedUrls: string[] = [];
  scenarioDeadlineMs: number | null = null;

  constructor(options: IWorldOptions) {
    super(options);
    this.baseUrl = String(process.env.BASE_URL || "http://localhost:18000").trim().replace(/\/+$/, "");
  }

  resetScenarioDeadline(deadlineMs = Date.now() + bddTimeouts.scenarioTimeoutMs): void {
    this.scenarioDeadlineMs = deadlineMs;
  }

  get fixtureHttpBaseUrl(): string {
    return sharedLocalTargetBaseUrl;
  }

  get recordedRobotsTxtHits(): string[] {
    return [...sharedRobotsTxtHits];
  }

  get recordedPrivateHits(): string[] {
    return [...sharedRobotHits];
  }

  get recordedUnavailableHits(): string[] {
    return [...sharedUnavailableHits];
  }

  get recordedRssHits(): string[] {
    return [...sharedRssHits];
  }

  resetPrivateHits(): void {
    sharedRobotsTxtHits = [];
    sharedRobotHits = [];
    sharedUnavailableHits = [];
    sharedRssHits = [];
  }

  async ensureAuthenticated(): Promise<string> {
    if (this.token) return this.token;
    if (sharedSessionToken) {
      this.token = sharedSessionToken;
      return this.token;
    }
    const creds = loadAcceptanceCredentials();
    const res = await this.api("POST", "/authenticate", {
      username: creds.user,
      password: creds.pass,
    });
    assert.equal(res.status, 200, `Login failed with HTTP ${res.status}`);
    const body = res.body as { token?: string };
    assert.ok(body?.token, "Missing Bearer JWT from /authenticate");
    this.token = body.token;
    sharedSessionToken = body.token;
    return this.token;
  }

  async api(
    method: "GET" | "POST" | "PUT" | "DELETE",
    apiPath: string,
    body?: unknown,
    options: { auth?: boolean; origin?: string; timeoutMs?: number } = {},
  ): Promise<{ status: number; body: any; headers: Headers }> {
    const normalized = apiPath.startsWith("/api") ? apiPath : `/api${apiPath.startsWith("/") ? apiPath : `/${apiPath}`}`;
    const headers: Record<string, string> = {
      Accept: "application/json",
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (options.origin) headers.Origin = options.origin;
    if (options.auth && this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }

    const response = await fetchWithBddTimeout(
      `${this.baseUrl}${normalized}`,
      {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      },
      {
        requestTimeoutMs: options.timeoutMs ?? bddTimeouts.requestTimeoutMs,
        scenarioDeadlineMs: this.scenarioDeadlineMs,
      },
    );
    const text = await response.text();
    let parsed: any = text;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }
    this.lastStatus = response.status;
    this.lastBody = parsed;
    return { status: response.status, body: parsed, headers: response.headers };
  }
}

setWorldConstructor(DenAcceptanceWorld);

Before(async function (this: DenAcceptanceWorld, { pickle }) {
  const tags = new Set(pickle.tags.map((t) => t.name));
  if ([...FROZEN_SKIP_TAGS].some((frozen) => tags.has(frozen))) {
    return "skipped";
  }
  this.lastStatus = null;
  this.lastBody = null;
  this.latestRun = null;
  this.robotsScrapeResult = null;
  this.fallbackScrapeResult = null;
  this.latestTrace = null;
  this.latestNewsletter = null;
  this.preparedXDrafts = [];
  this.robotsCheckedUrls = [];
  this.resetPrivateHits();
  this.resetScenarioDeadline();
  return undefined;
});

After(async function (this: DenAcceptanceWorld) {
  this.preparedXDrafts = [];
});
