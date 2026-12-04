import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

const baseUrl = String(process.env.UAT_BASE_URL || "http://127.0.0.1:8000").replace(/\/+$/, "");
const requestTimeoutMs = clampNumber(process.env.UAT_REQUEST_TIMEOUT_MS, 1000, 120000, 20000);
const pipelineTimeoutSec = clampNumber(process.env.UAT_PIPELINE_TIMEOUT_SEC, 30, 900, 240);
const allowDraftMutation = parseBool(process.env.UAT_ALLOW_DRAFT_MUTATION, false);
const allowConfigMutation = parseBool(process.env.UAT_ALLOW_CONFIG_MUTATION, false);
const strictDocParity = parseBool(process.env.UAT_STRICT_DOC_PARITY, false);
const disableExistingSources = parseBool(process.env.UAT_DISABLE_EXISTING_SOURCES, true);
const authBearerToken = String(process.env.UAT_AUTH_BEARER_TOKEN || "").trim();
const authUsername = String(process.env.UAT_AUTH_USERNAME || process.env.INTERNAL_AUTH_USERNAME || "").trim();
const authPassword = String(process.env.UAT_AUTH_PASSWORD || process.env.INTERNAL_AUTH_PASSWORD || "");
const localLlmEndpointOverride = String(process.env.UAT_LOCAL_LLM_ENDPOINT_URL || "").trim();
const localLlmModelOverride = String(process.env.UAT_LOCAL_LLM_MODEL || "").trim();
const localLlmApiKeyOverride = String(process.env.UAT_LOCAL_LLM_API_KEY || process.env.OPENAI_API_KEY || "").trim();
const autoStartMockLocalLlm = parseBool(process.env.UAT_AUTO_START_MOCK_LOCAL_LLM, true);
const mockLocalLlmHost = String(process.env.UAT_MOCK_LLM_HOST || "127.0.0.1").trim() || "127.0.0.1";
const mockLocalLlmPort = clampNumber(process.env.UAT_MOCK_LLM_PORT, 1024, 65535, 8081);
const reportPath = String(
  process.env.UAT_REPORT_PATH || path.resolve(process.cwd(), ".runtime/uat-workflows-report.json"),
);

const summary = {
  baseUrl,
  startedAt: new Date().toISOString(),
  settings: {
    disableExistingSources,
    authMode: authBearerToken ? "bearer" : authUsername && authPassword ? "username_password" : "none",
    autoStartMockLocalLlm,
    localLlmOverride: {
      endpointUrl: localLlmEndpointOverride || null,
      model: localLlmModelOverride || null,
      apiKeyConfigured: Boolean(localLlmApiKeyOverride),
    },
  },
  totals: { pass: 0, warn: 0, fail: 0, skip: 0 },
  results: [],
};

let runtimeBearerToken = authBearerToken;
let authenticatedDuringRun = false;
let sourceStateSnapshot = [];
let runtimeLocalLlmEndpoint = localLlmEndpointOverride;
let runtimeLocalLlmModel = localLlmModelOverride;
let runtimeLocalLlmApiKey = localLlmApiKeyOverride;
let mockLocalLlmProcess = null;

function clampNumber(raw, min, max, fallback) {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

function parseBool(raw, fallback) {
  if (raw == null) return fallback;
  const value = String(raw).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(value)) return true;
  if (["0", "false", "no", "off"].includes(value)) return false;
  return fallback;
}

function normalizeBaseUrl(value) {
  return String(value || "").trim().replace(/\/+$/, "");
}

function errorCodeOf(response) {
  return String(response?.json?.code || "").trim();
}

function updateLocalLlmSettingsSummary() {
  summary.settings.localLlmOverride = {
    endpointUrl: runtimeLocalLlmEndpoint || null,
    model: runtimeLocalLlmModel || null,
    apiKeyConfigured: Boolean(runtimeLocalLlmApiKey),
    autoMockStarted: Boolean(mockLocalLlmProcess),
  };
}

function trimText(value, max = 350) {
  const text = String(value ?? "");
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function canReachUrl(url, timeoutMs = 1500) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { method: "GET", signal: controller.signal });
    return response.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

async function localLlmReady(baseUrl) {
  const root = normalizeBaseUrl(baseUrl);
  if (!root) return false;
  for (const endpoint of ["/health", "/v1/models", "/api/tags"]) {
    if (await canReachUrl(`${root}${endpoint}`)) return true;
  }
  return false;
}

async function waitFor(condition, timeoutMs, intervalMs) {
  const startedAt = Date.now();
  while (Date.now() - startedAt <= timeoutMs) {
    if (await condition()) return true;
    await sleep(intervalMs);
  }
  return false;
}

async function ensureLocalLlmRuntime() {
  if (runtimeLocalLlmEndpoint || runtimeLocalLlmModel || runtimeLocalLlmApiKey) {
    updateLocalLlmSettingsSummary();
    return;
  }
  if (!autoStartMockLocalLlm) {
    updateLocalLlmSettingsSummary();
    return;
  }

  const base = normalizeBaseUrl(`http://${mockLocalLlmHost}:${mockLocalLlmPort}`);
  if (await localLlmReady(base)) {
    runtimeLocalLlmEndpoint = base;
    runtimeLocalLlmModel = "local-model";
    updateLocalLlmSettingsSummary();
    console.log(`UAT local LLM detected at ${base}`);
    return;
  }

  const mockScript = path.resolve(process.cwd(), "scripts/mock-local-llm.mjs");
  mockLocalLlmProcess = spawn(process.execPath, [mockScript], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      MOCK_LLM_HOST: mockLocalLlmHost,
      MOCK_LLM_PORT: String(mockLocalLlmPort),
    },
    stdio: "ignore",
  });

  const ready = await waitFor(() => localLlmReady(base), 8000, 250);
  if (ready) {
    runtimeLocalLlmEndpoint = base;
    runtimeLocalLlmModel = "local-model";
    updateLocalLlmSettingsSummary();
    console.log(`UAT local LLM mock started at ${base}`);
    return;
  }

  try {
    mockLocalLlmProcess.kill("SIGTERM");
  } catch {
    // noop
  }
  mockLocalLlmProcess = null;
  updateLocalLlmSettingsSummary();
  console.warn(`UAT local LLM mock failed to start at ${base}`);
}

async function cleanupLocalLlmRuntime() {
  if (!mockLocalLlmProcess) return;
  const child = mockLocalLlmProcess;
  mockLocalLlmProcess = null;
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // noop
      }
      resolve();
    }, 2000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      child.kill("SIGTERM");
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
  updateLocalLlmSettingsSummary();
}

async function request(method, endpoint, options = {}) {
  const expectedStatuses = Array.isArray(options.expectedStatuses)
    ? options.expectedStatuses
    : [options.expectedStatus ?? 200];

  const url = `${baseUrl}${endpoint}`;
  const headers = { ...(options.headers || {}) };
  if (options.auth !== false && runtimeBearerToken) {
    headers.Authorization = `Bearer ${runtimeBearerToken}`;
  }
  let body;
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(options.body);
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? requestTimeoutMs);

  try {
    const response = await fetch(url, {
      method,
      headers,
      body,
      signal: controller.signal,
    });
    const text = await response.text();
    let json = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }

    if (!expectedStatuses.includes(response.status)) {
      throw new Error(
        `Unexpected HTTP ${response.status} for ${method} ${endpoint}. Body: ${trimText(text || "<empty>")}`,
      );
    }

    return { status: response.status, json, text };
  } finally {
    clearTimeout(timeout);
  }
}

function recordResult(id, title, status, message, details = null) {
  summary.totals[status] += 1;
  summary.results.push({ id, title, status, message, details });
  const prefix = status.toUpperCase().padEnd(4, " ");
  const line = `[${prefix}] ${id} ${title} :: ${message}`;
  if (status === "fail") {
    console.error(line);
  } else {
    console.log(line);
  }
}

async function runCase(id, title, fn) {
  const started = Date.now();
  try {
    const output = (await fn()) || {};
    const status = output.status || "pass";
    const message = output.message || "ok";
    const details = output.details ?? null;
    recordResult(id, title, status, `${message} (${Date.now() - started} ms)`, details);
  } catch (error) {
    recordResult(
      id,
      title,
      "fail",
      `${String(error instanceof Error ? error.message : error)} (${Date.now() - started} ms)`,
    );
  }
}

function isAuthGuardStatus(status) {
  return status === 401 || status === 403 || status === 503;
}

async function bootstrapAuth() {
  if (runtimeBearerToken) return;
  if (!authUsername || !authPassword) return;
  try {
    const auth = await request("POST", "/authenticate", {
      auth: false,
      body: { username: authUsername, password: authPassword },
      expectedStatuses: [200, 400, 401, 403, 429, 503],
    });
    const token = String(auth.json?.token || "").trim();
    if (auth.status === 200 && token) {
      runtimeBearerToken = token;
      authenticatedDuringRun = true;
      console.log("UAT auth bootstrap succeeded via /authenticate");
      return;
    }
    console.warn(`UAT auth bootstrap did not yield a token (HTTP ${auth.status}); continuing without auth`);
  } catch (error) {
    console.warn(`UAT auth bootstrap failed: ${String(error instanceof Error ? error.message : error)}`);
  }
}

async function logoutAuthIfNeeded() {
  if (!authenticatedDuringRun || !runtimeBearerToken) return;
  try {
    await request("POST", "/logout", { expectedStatuses: [200, 401, 403] });
  } catch (error) {
    console.warn(`UAT auth logout failed: ${String(error instanceof Error ? error.message : error)}`);
  }
}

async function snapshotAndDisableSources() {
  const response = await request("GET", "/sources", { expectedStatuses: [200, 401, 403, 503] });
  if (response.status !== 200 || !Array.isArray(response.json)) {
    console.warn(`UAT source isolation skipped (GET /sources -> HTTP ${response.status})`);
    return;
  }

  sourceStateSnapshot = response.json
    .map((item) => ({ id: String(item?.id || "").trim(), enabled: Boolean(item?.enabled) }))
    .filter((item) => item.id.length > 0);

  let disabledCount = 0;
  for (const row of sourceStateSnapshot) {
    if (!row.enabled) continue;
    const toggle = await request("POST", `/sources/${row.id}/toggle?enabled=false`, { expectedStatuses: [200, 404] });
    if (toggle.status === 200) {
      disabledCount += 1;
    }
  }
  console.log(`UAT source isolation enabled: disabled=${disabledCount} total=${sourceStateSnapshot.length}`);
}

async function restoreSources() {
  if (!sourceStateSnapshot.length) return;
  let restored = 0;
  for (const row of sourceStateSnapshot) {
    const toggle = await request("POST", `/sources/${row.id}/toggle?enabled=${row.enabled ? "true" : "false"}`, {
      expectedStatuses: [200, 404],
    });
    if (toggle.status === 200) {
      restored += 1;
    }
  }
  console.log(`UAT source isolation restore completed: restored=${restored} tracked=${sourceStateSnapshot.length}`);
}

async function runUat() {
  console.log(`Running UAT against ${baseUrl}`);
  if (runtimeBearerToken) {
    console.log("UAT requests will include Authorization bearer token");
  }
  if (disableExistingSources) {
    console.log("UAT source isolation is enabled (existing sources temporarily disabled)");
  }

  await runCase("UAT-001", "Health and Dashboard", async () => {
    const health = await request("GET", "/health");
    assert(health.json?.status === "ok", "GET /health did not return {status:'ok'}");

    const verbose = await request("GET", "/health/verbose?probe=false");
    const checks = Array.isArray(verbose.json?.checks) ? verbose.json.checks : [];
    const ids = new Set(checks.map((check) => String(check?.id || "")));
    for (const id of ["database.mongodb", "scheduler.cron", "sanity.scraper", "sanity.news_converter"]) {
      assert(ids.has(id), `GET /health/verbose missing check: ${id}`);
    }

    const dashboard = await request("GET", "/dashboard/");
    assert(dashboard.status === 200, "GET /dashboard/ did not return 200");

    return { message: "Core health and dashboard routes are reachable" };
  });

  await runCase("UAT-002", "Source Management CRUD", async () => {
    const sourceName = `UAT RSS ${Date.now()}`;
    let createdId = "";
    try {
      const created = await request("POST", "/sources", {
        body: {
          sourceType: "rss",
          name: sourceName,
          enabled: true,
          priority: 777,
          pollingMinutes: 1440,
          tagsJson: ["uat"],
          configJson: { url: "https://news.ycombinator.com/rss" },
        },
      });
      createdId = String(created.json?.id || "").trim();
      assert(createdId.length > 0, "POST /sources did not return a valid source id");

      const updated = await request("PUT", `/sources/${createdId}`, {
        body: {
          pollingMinutes: 60,
          priority: 778,
          tagsJson: ["uat", "edited"],
        },
      });
      assert(Number(updated.json?.pollingMinutes) === 60, "PUT /sources/:id did not update pollingMinutes");

      const disabled = await request("POST", `/sources/${createdId}/toggle?enabled=false`);
      assert(disabled.json?.enabled === false, "POST /sources/:id/toggle?enabled=false did not disable source");
      const enabled = await request("POST", `/sources/${createdId}/toggle?enabled=true`);
      assert(enabled.json?.enabled === true, "POST /sources/:id/toggle?enabled=true did not enable source");

      const list = await request("GET", "/sources");
      const items = Array.isArray(list.json) ? list.json : [];
      assert(items.some((item) => String(item?.id || "").trim() === createdId), "Created source not found in GET /sources");

      return { message: `Source CRUD passed for sourceId=${createdId}` };
    } finally {
      if (createdId) {
        await request("DELETE", `/sources/${createdId}`, { expectedStatuses: [200, 404] });
      }
    }
  });

  await runCase("UAT-003", "Pipeline Async Run", async () => {
    let tempSourceId = "";
    try {
      const list = await request("GET", "/sources");
      const existingEnabled = (Array.isArray(list.json) ? list.json : [])
        .filter((item) => item?.enabled === true)
        .map((item) => String(item?.id || "").trim())
        .filter(Boolean);
      let sourceIds = existingEnabled.slice(0, 1);

      if (!sourceIds.length) {
        const created = await request("POST", "/sources", {
          body: {
            sourceType: "rss",
            name: `UAT Pipeline RSS ${Date.now()}`,
            enabled: true,
            priority: 999,
            pollingMinutes: 1440,
            tagsJson: ["uat-pipeline"],
            configJson: { url: "https://news.ycombinator.com/rss" },
          },
        });
        tempSourceId = String(created.json?.id || "").trim();
        assert(tempSourceId.length > 0, "POST /sources did not return a valid source id for UAT-003");
        sourceIds = [tempSourceId];
      }

      const preflight = await request("GET", "/pipeline/preflight");
      assert(Array.isArray(preflight.json?.checks), "GET /pipeline/preflight did not return a cross-check list");
      assert(preflight.json?.ready === true, `Pipeline preflight blocked UAT: ${JSON.stringify(preflight.json?.blockers || [])}`);

      const idempotencyKey = `uat-trigger-${Date.now()}`;
      const reason = "UAT async pipeline validation";
      const prepared = await request("POST", "/pipeline/operations/prepare", {
        body: {
          operation: "trigger",
          sourceIds,
          idempotencyKey,
          reason,
        },
        expectedStatuses: [200, 401, 403, 503],
      });
      if (isAuthGuardStatus(prepared.status)) {
        const code = errorCodeOf(prepared);
        if (prepared.status === 503 && code === "auth_unconfigured") {
          return { status: "skip", message: "Pipeline trigger is gated, but internal auth is not configured in this runtime" };
        }
        if ((prepared.status === 401 || prepared.status === 403) && !runtimeBearerToken && !(authUsername && authPassword)) {
          return { status: "skip", message: "Pipeline trigger requires admin auth (set UAT_AUTH_USERNAME/UAT_AUTH_PASSWORD to validate)" };
        }
        throw new Error(`POST /pipeline/operations/prepare failed with HTTP ${prepared.status}: ${prepared.text}`);
      }
      const confirmation = String(prepared.json?.confirmationPhrase || "").trim();
      assert(confirmation, "POST /pipeline/operations/prepare did not return confirmationPhrase");

      const kick = await request("POST", "/pipeline/run/async", {
        body: { sourceIds, idempotencyKey, reason, confirmation },
        expectedStatus: 202,
      });
      const commandId = String(kick.json?.commandId || "").trim();
      const runId = String(kick.json?.runId || "").trim();
      assert(runId, "POST /pipeline/run/async did not return runId");

      const outboxWarning = Array.isArray(preflight.json?.warnings)
        && preflight.json.warnings.some((item) => String(item?.id || "") === "eventing.outbox_dispatcher");

      let latest = null;
      let lastCommandStatus = null;
      const started = Date.now();
      while (Date.now() - started < pipelineTimeoutSec * 1000) {
        if (commandId) {
          const cmd = await request("GET", `/pipeline/operations/${commandId}/status`, { expectedStatuses: [200, 404] });
          if (cmd.status === 200) {
            lastCommandStatus = cmd.json;
          }
        }
        const run = await request("GET", `/pipeline/runs/${runId}`, { expectedStatuses: [200, 404] });
        if (run.status === 404) {
          if (
            outboxWarning
            && lastCommandStatus
            && String(lastCommandStatus.status || "") === "accepted"
            && ["pending", "processing"].includes(String(lastCommandStatus.deliveryStatus || ""))
          ) {
            return {
              status: "warn",
              message: `Pipeline command ${commandId} accepted in MongoDB outbox (deliveryStatus=${lastCommandStatus.deliveryStatus}; no broker connected in smoke runtime)`,
            };
          }
          await sleep(2000);
          continue;
        }
        latest = run.json;
        if (String(latest?.status || "").toLowerCase() !== "running") break;
        await sleep(3000);
      }

      assert(latest, "Pipeline run record did not appear before timeout");
      const finalStatus = String(latest?.status || "").toLowerCase();
      assert(finalStatus !== "running", `Pipeline run ${runId} remained in running state after ${pipelineTimeoutSec}s`);

      const logs = await request("GET", `/pipeline/runs/${runId}/logs/page?limit=20`);
      const logItems = Array.isArray(logs.json?.items) ? logs.json.items : [];
      assert(logItems.length > 0, "Pipeline run has no logs");

      await request("GET", `/pipeline/runs/${runId}/output`);

      if (finalStatus === "success") {
        return { message: `Pipeline run completed successfully (${runId})` };
      }
      return {
        status: "warn",
        message: `Pipeline run finished as ${finalStatus} (${runId}); workflow endpoints still functional`,
      };
    } finally {
      if (tempSourceId) {
        await request("DELETE", `/sources/${tempSourceId}`, { expectedStatuses: [200, 404] });
      }
    }
  });

  await runCase("UAT-004", "News and Cluster Browse", async () => {
    const page = await request("GET", "/articles/page?limit=10&includeAllDates=true");
    const items = Array.isArray(page.json?.items) ? page.json.items : [];
    assert(Array.isArray(items), "GET /articles/page did not return items[]");

    if (items.length === 0) {
      return { status: "warn", message: "No articles available to validate detail/cluster workflows" };
    }

    const articleId = String(items[0]?.id || "").trim();
    assert(articleId.length > 0, "First article does not have a valid id");
    await request("GET", `/articles/${articleId}`);

    const clusterId = String(items[0]?.clusterId || "").trim();
    if (clusterId) {
      await request("GET", `/clusters/${clusterId}`);
      return { message: `Validated article and cluster views (articleId=${articleId}, clusterId=${clusterId})` };
    }
    return { status: "warn", message: `Validated article view (articleId=${articleId}); no clusterId on sampled article` };
  });

  await runCase("UAT-005", "Observability Endpoints", async () => {
    await request("GET", "/system/logs/recent?limit=20");
    await request("GET", "/system/metrics?days=7");
    await request("GET", "/system/recovery?days=7");
    await request("GET", "/stats");
    return { message: "Metrics, recovery, logs, and stats endpoints are reachable" };
  });

  await runCase("UAT-006", "Newsletter Read Workflow", async () => {
    const latest = await request("GET", "/newsletter/documents/latest");
    const doc = latest.json;
    if (!doc || typeof doc !== "object") {
      return { status: "warn", message: "No newsletter document exists yet (run pipeline to generate one)" };
    }

    const documentId = String(doc.id || "").trim();
    assert(documentId, "Latest newsletter document has no id");
    await request("GET", `/newsletter/documents/${documentId}`);
    const versions = await request("GET", `/newsletter/documents/${documentId}/versions?limit=20`);
    assert(Array.isArray(versions.json?.items), "Newsletter versions endpoint did not return items[]");

    return { message: `Newsletter read workflow passed for documentId=${documentId}` };
  });

  await runCase("UAT-007", "Newsletter Save Draft Workflow", async () => {
    if (!allowDraftMutation) {
      return { status: "skip", message: "Set UAT_ALLOW_DRAFT_MUTATION=true to run save-draft mutation test" };
    }

    const latest = await request("GET", "/newsletter/documents/latest");
    const doc = latest.json;
    if (!doc || typeof doc !== "object") {
      return { status: "warn", message: "No newsletter document available for save-draft mutation test" };
    }

    const documentId = String(doc.id || "").trim();
    const collection = Array.isArray(doc.newsletter?.news_collections) ? doc.newsletter.news_collections[0] : null;
    const variants = Array.isArray(collection?.language_variants) ? collection.language_variants : [];
    const variant = variants.find((item) => String(item?.language || "").toLowerCase() === "en") || variants[0];
    if (!collection?.collection_id || !variant) {
      return { status: "warn", message: "Newsletter document missing collection/variant data for save-draft test" };
    }

    const saved = await request("POST", `/newsletter/documents/${documentId}/save-draft`, {
      body: {
        collectionId: String(collection.collection_id),
        language: String(variant.language || "en"),
        headline: String(variant.headline || "UAT headline"),
        contentMarkdown: String(variant.content_markdown || ""),
        contentText: String(variant.content_text || ""),
        tone: String(variant.tone || "neutral"),
        contextLevel: String(variant.context_level || "standard"),
        note: "UAT save-draft validation",
      },
    });

    assert(String(saved.json?.id || "") === documentId, "save-draft response did not return expected document");
    return { message: `save-draft workflow passed for documentId=${documentId}` };
  });

  await runCase("UAT-008", "Runtime Config and Secrets Read", async () => {
    const config = await request("GET", "/system/config", { expectedStatuses: [200, 401, 403, 503] });
    if (isAuthGuardStatus(config.status)) {
      const code = errorCodeOf(config);
      if (config.status === 503 && code === "auth_unconfigured") {
        return {
          status: "skip",
          message: "Runtime system endpoints are gated, but internal auth is not configured in this runtime",
        };
      }
      if ((config.status === 401 || config.status === 403) && !runtimeBearerToken && !(authUsername && authPassword)) {
        return {
          status: "skip",
          message: "Runtime system endpoints require admin auth (set UAT_AUTH_USERNAME/UAT_AUTH_PASSWORD to validate)",
        };
      }
      return {
        status: "warn",
        message: `Runtime system endpoints require admin auth or are unconfigured (GET /system/config -> ${config.status})`,
      };
    }
    assert(Array.isArray(config.json), "GET /system/config did not return an array");
    assert(config.json.some((item) => item?.key === "LOG_LEVEL"), "system config does not include LOG_LEVEL");

    const secrets = await request("GET", "/system/secrets", { expectedStatuses: [200, 401, 403, 503] });
    if (isAuthGuardStatus(secrets.status)) {
      const code = errorCodeOf(secrets);
      if (secrets.status === 503 && code === "auth_unconfigured") {
        return {
          status: "skip",
          message: "Runtime secrets endpoint is gated, but internal auth is not configured in this runtime",
        };
      }
      if ((secrets.status === 401 || secrets.status === 403) && !runtimeBearerToken && !(authUsername && authPassword)) {
        return {
          status: "skip",
          message: "Runtime secrets endpoint requires admin auth (set UAT_AUTH_USERNAME/UAT_AUTH_PASSWORD to validate)",
        };
      }
      return {
        status: "warn",
        message: `Runtime system secrets endpoint is gated (GET /system/secrets -> ${secrets.status})`,
      };
    }
    assert(Array.isArray(secrets.json), "GET /system/secrets did not return an array");
    assert(secrets.json.some((item) => item?.key === "OPENAI_API_KEY"), "system secrets missing OPENAI_API_KEY");

    return { message: "Runtime config/secrets read endpoints passed" };
  });

  await runCase("UAT-009", "Runtime Config Update (No-op)", async () => {
    if (!allowConfigMutation) {
      return { status: "skip", message: "Set UAT_ALLOW_CONFIG_MUTATION=true to run config PUT no-op test" };
    }

    const config = await request("GET", "/system/config", { expectedStatuses: [200, 401, 403, 503] });
    if (isAuthGuardStatus(config.status)) {
      const code = errorCodeOf(config);
      if (config.status === 503 && code === "auth_unconfigured") {
        return { status: "skip", message: "Runtime config update skipped (internal auth is unconfigured)" };
      }
      if ((config.status === 401 || config.status === 403) && !runtimeBearerToken && !(authUsername && authPassword)) {
        return { status: "skip", message: "Runtime config update skipped (admin auth credentials not provided)" };
      }
      return { status: "warn", message: `Runtime config update skipped (GET /system/config -> ${config.status})` };
    }
    const logLevel = (Array.isArray(config.json) ? config.json : []).find((item) => item?.key === "LOG_LEVEL");
    const currentValue = String(logLevel?.value || "").trim();
    assert(currentValue, "LOG_LEVEL current value is empty");

    const updated = await request("PUT", "/system/config/LOG_LEVEL", {
      body: { value: currentValue },
      expectedStatuses: [200, 401, 403, 503],
    });
    if (isAuthGuardStatus(updated.status)) {
      const code = errorCodeOf(updated);
      if (updated.status === 503 && code === "auth_unconfigured") {
        return { status: "skip", message: "Runtime config update skipped (internal auth is unconfigured)" };
      }
      if ((updated.status === 401 || updated.status === 403) && !runtimeBearerToken && !(authUsername && authPassword)) {
        return { status: "skip", message: "Runtime config update skipped (admin auth credentials not provided)" };
      }
      return { status: "warn", message: `Runtime config update skipped (PUT /system/config/LOG_LEVEL -> ${updated.status})` };
    }
    assert(String(updated.json?.value || "") === currentValue, "No-op LOG_LEVEL update did not persist expected value");

    return { message: `No-op LOG_LEVEL update passed (${currentValue})` };
  });

  await runCase("UAT-010", "Local LLM Workflow Surface", async () => {
    const runs = await request("GET", "/local-llm/runs/page?limit=5");
    assert(Array.isArray(runs.json?.items), "/local-llm/runs/page did not return items[]");

    const sessions = await request("GET", "/local-llm/sessions/page?limit=5");
    assert(Array.isArray(sessions.json?.items), "/local-llm/sessions/page did not return items[]");

    const strictOverrideMode = Boolean(runtimeLocalLlmEndpoint || runtimeLocalLlmModel || runtimeLocalLlmApiKey);
    const promptBody = {
      userPrompt: "UAT ping",
      store: false,
      ...(runtimeLocalLlmEndpoint ? { endpointUrl: runtimeLocalLlmEndpoint } : {}),
      ...(runtimeLocalLlmModel ? { model: runtimeLocalLlmModel } : {}),
      ...(runtimeLocalLlmApiKey ? { apiKey: runtimeLocalLlmApiKey } : {}),
    };

    try {
      const promptProbe = await request("POST", "/local-llm/prompt", {
        body: promptBody,
        expectedStatuses: [200, 500],
        timeoutMs: 30000,
      });

      if (promptProbe.status === 200) {
        if (strictOverrideMode) {
          return {
            message: `Local LLM prompt endpoint succeeded with override endpoint/model (${runtimeLocalLlmEndpoint || "configured"}, ${runtimeLocalLlmModel || "default"})`,
          };
        }
        return { message: "Local LLM prompt endpoint succeeded (200)" };
      }
      if (strictOverrideMode) {
        throw new Error(
          `Local LLM prompt endpoint returned 500 while override mode is enabled (${runtimeLocalLlmEndpoint || "configured endpoint"})`,
        );
      }
      return { status: "warn", message: "Local LLM prompt endpoint returned 500 (likely endpoint/model availability)" };
    } catch (error) {
      if (strictOverrideMode) {
        throw error;
      }
      return {
        status: "warn",
        message: `Local LLM prompt probe failed (${String(error instanceof Error ? error.message : error)})`,
      };
    }
  });

  await runCase("UAT-011", "Runbook/API Parity: Recover Route", async () => {
    const response = await request("POST", "/pipeline/runs/uat-does-not-exist/recover", {
      body: {
        idempotencyKey: `uat-recover-${Date.now()}`,
        reason: "UAT recover parity check",
      },
      expectedStatuses: [200, 400, 401, 403, 404, 405, 409, 503],
    });
    const code = errorCodeOf(response);
    if (response.status === 503 && code === "pipeline_preflight_blocked") {
      return { message: "Recover route reachable and enforced pipeline preflight gate (503 pipeline_preflight_blocked)" };
    }
    if (response.status === 409 && code) {
      return { message: `Recover route reachable and enforced pipeline policy (${response.status} ${code})` };
    }
    if (isAuthGuardStatus(response.status)) {
      if (response.status === 503 && code === "auth_unconfigured") {
        return { status: "skip", message: "Recover route is gated, but internal auth is not configured in this runtime" };
      }
      if ((response.status === 401 || response.status === 403) && !runtimeBearerToken && !(authUsername && authPassword)) {
        return { status: "skip", message: "Recover route requires admin auth (set UAT_AUTH_USERNAME/UAT_AUTH_PASSWORD to validate)" };
      }
      throw new Error(`POST /pipeline/runs/uat-does-not-exist/recover failed with HTTP ${response.status}: ${response.text}`);
    }

    if (response.status === 404 && code === "pipeline_run_not_found") {
      return { message: "Recover route reachable and returned 404 pipeline_run_not_found for unknown runId" };
    }

    if (response.status === 404 || response.status === 405) {
      if (strictDocParity) {
        throw new Error(
          "Runbook documents POST /pipeline/runs/<run_id>/recover, but route is missing (404/405).",
        );
      }
      return {
        status: "warn",
        message: "Runbook-documented recover route is not implemented (404/405)",
        details: { status: response.status },
      };
    }

    return { message: `Recover route reachable with status ${response.status}` };
  });
}

function writeReport() {
  summary.finishedAt = new Date().toISOString();
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, JSON.stringify(summary, null, 2));
  console.log(`UAT report written to ${reportPath}`);
}

function printFinalSummary() {
  const totals = summary.totals;
  console.log(
    `UAT summary: pass=${totals.pass} warn=${totals.warn} fail=${totals.fail} skip=${totals.skip}`,
  );
}

try {
  await bootstrapAuth();
  await ensureLocalLlmRuntime();
  if (disableExistingSources) {
    await snapshotAndDisableSources();
  }
  await runUat();
} finally {
  if (disableExistingSources) {
    await restoreSources().catch((error) => {
      console.warn(`UAT source restore failed: ${String(error instanceof Error ? error.message : error)}`);
    });
  }
  await logoutAuthIfNeeded().catch((error) => {
    console.warn(`UAT auth cleanup failed: ${String(error instanceof Error ? error.message : error)}`);
  });
  await cleanupLocalLlmRuntime().catch((error) => {
    console.warn(`UAT local LLM cleanup failed: ${String(error instanceof Error ? error.message : error)}`);
  });
  writeReport();
  printFinalSummary();
}
process.exitCode = summary.totals.fail > 0 ? 1 : 0;
