import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createDashboardSeed } from "./dashboardSeed.mjs";

const dashboardRoot = path.resolve(fileURLToPath(new URL("../../../public/dashboard/", import.meta.url)));

function page(items) {
  return { items, total: items.length, limit: 100, offset: 0 };
}

function json(response, status, payload) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(JSON.stringify(payload));
}

async function requestBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  if (!chunks.length) return null;
  const raw = Buffer.concat(chunks).toString("utf8");
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function workflowSummary(proposals) {
  return {
    total: proposals.length,
    awaitingHumanReview: proposals.filter((item) => item.status === "proposed").length,
    sandboxEligible: proposals.filter((item) => item.status === "approved_for_sandbox").length,
    implementationQueued: proposals.filter((item) => item.implementation?.status === "queued").length,
    rejected: proposals.filter((item) => item.status === "rejected").length,
    governanceBlocked: 0,
    continuityRequired: proposals.length,
    proposalGenerationEnabled: true,
    implementationQueueAvailable: true,
    implementationDispatcherAvailable: false,
    sandboxExecutorAvailable: false,
    deploymentExecutorAvailable: false,
  };
}

export async function startDashboardFixtureServer() {
  const state = createDashboardSeed();
  const requests = [];
  let showProposals = true;
  let nextSourceId = 2;

  const server = createServer(async (request, response) => {
    const url = new URL(request.url || "/", "http://localhost");
    const method = String(request.method || "GET").toUpperCase();
    const body = await requestBody(request);
    requests.push({ method, path: url.pathname, search: url.search, body });

    if (url.pathname === "/favicon.ico") {
      response.writeHead(204);
      response.end();
      return;
    }

    if (url.pathname === "/dashboard" || url.pathname === "/dashboard/") {
      const html = await readFile(path.join(dashboardRoot, "index.html"), "utf8");
      const isolatedHtml = html.replace(
        '<script src="https://cdn.jsdelivr.net/npm/chart.js"></script>',
        '<script>window.Chart = class { destroy() {} };</script>',
      );
      response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      response.end(isolatedHtml);
      return;
    }

    if (url.pathname.startsWith("/dashboard/")) {
      const relative = url.pathname.slice("/dashboard/".length);
      if (!relative || relative.includes("..") || relative.includes("/")) {
        json(response, 404, { detail: "not_found" });
        return;
      }
      try {
        const content = await readFile(path.join(dashboardRoot, relative));
        const contentType = relative.endsWith(".css")
          ? "text/css; charset=utf-8"
          : relative.endsWith(".js")
            ? "text/javascript; charset=utf-8"
            : "application/octet-stream";
        response.writeHead(200, { "content-type": contentType, "cache-control": "no-store" });
        response.end(content);
      } catch {
        json(response, 404, { detail: "not_found" });
      }
      return;
    }

    if (url.pathname === "/__e2e__/proposals/visibility" && method === "POST") {
      showProposals = Boolean(body?.visible);
      json(response, 200, { visible: showProposals });
      return;
    }

    if (url.pathname === "/health") return json(response, 200, { status: "ok" });
    if (url.pathname === "/health/verbose") {
      return json(response, 200, {
        status: "warn",
        checks: [{ id: "scraper.fixture", category: "integration", status: "warn", message: "Fixture warning", latencyMs: 1 }],
      });
    }
    if (url.pathname === "/auth/passkeys/status") {
      return json(response, 200, { configured: false, configuredCount: 0, bootstrapAvailable: false });
    }
    if (url.pathname === "/taxonomy/packs") {
      return json(response, 200, { groups: [{ id: "general", label: "General", packs: [{ id: "vla", label: "VLA" }] }] });
    }
    if (url.pathname === "/stats") return json(response, 200, { sources: state.sources.length, articles: 3, runs: 1, duplicates: 1 });
    if (url.pathname === "/posts/latest") return json(response, 200, null);
    if (url.pathname === "/system/metrics") {
      return json(response, 200, {
        articlesByDay: [{ label: "2026-08-10", value: 3 }],
        runsByDay: [{ label: "2026-08-10", success: 0, partial: 1, failed: 0 }],
        recovery: {},
        editorialHarness: {},
      });
    }
    if (url.pathname === "/system/config") return json(response, 200, []);
    if (url.pathname === "/system/secrets") return json(response, 200, []);
    if (url.pathname === "/system/setup-readiness") {
      return json(response, 200, {
        draftGeneration: {
          provider: "ollama",
          credentialRequired: false,
          credentialConfigured: true,
          ready: true,
        },
      });
    }
    if (url.pathname === "/scheduler/jobs") return json(response, 200, { items: [] });

    if (url.pathname === "/sources/page") {
      const items = url.searchParams.get("sourceType") === "x" ? [] : state.sources;
      return json(response, 200, page(items));
    }
    if (url.pathname === "/sources/health") {
      return json(response, 200, state.sources.map((source) => ({
        sourceId: source.id,
        successCount: 5,
        warningCount: 1,
        errorCount: 0,
        signalAcceptedCount: 4,
        signalRejectedCount: 1,
        successRate: 1,
      })));
    }
    if (url.pathname === "/sources/test-scrape" && method === "POST") {
      return json(response, 200, {
        sourceType: body?.sourceType || "scrape",
        fetchedCount: 2,
        acceptedCount: 1,
        rejectedCount: 1,
        warnings: [],
        errors: [],
        items: [
          { title: "Fixture accepted EV article", url: "https://fixture.example/a", accepted: true, signalScore: 8, jargonScore: 3, is2026Trend: true, trendPack: "vla" },
          { title: "Fixture rejected article", url: "https://fixture.example/b", accepted: false, signalScore: 0, jargonScore: 0, skipReason: "below_min_signal_score" },
        ],
      });
    }
    if (url.pathname === "/sources" && method === "POST") {
      const source = {
        id: `64b00000000000000000000${nextSourceId++}`,
        ...body,
        authConfigured: false,
        lastFetchedAt: null,
      };
      state.sources.push(source);
      return json(response, 201, source);
    }

    const sourceMatch = url.pathname.match(/^\/sources\/([^/]+)(?:\/toggle)?$/);
    if (sourceMatch) {
      const sourceId = decodeURIComponent(sourceMatch[1]);
      const source = state.sources.find((item) => item.id === sourceId);
      if (!source) return json(response, 404, { detail: "source_not_found" });
      if (url.pathname.endsWith("/toggle") && method === "POST") {
        source.enabled = url.searchParams.get("enabled") === "true";
        return json(response, 200, source);
      }
      if (method === "PUT") {
        Object.assign(source, body || {});
        return json(response, 200, source);
      }
      if (method === "DELETE") {
        state.sources.splice(state.sources.indexOf(source), 1);
        response.writeHead(204);
        response.end();
        return;
      }
    }

    if (url.pathname === "/pipeline/preflight") {
      return json(response, 200, {
        ready: true,
        checkedAt: nowIso(),
        checks: [
          { id: "database.mongodb", label: "MongoDB authority", status: "ready", required: true, detail: "replica-set writable endpoint is reachable." },
          { id: "sources.enabled", label: "Enabled sources", status: "ready", required: true, detail: "2 enabled source(s) are available." },
          { id: "pipeline.active_run", label: "Active pipeline lease", status: "ready", required: true, detail: "No conflicting pipeline run is active." },
        ],
        blockers: [],
        warnings: [],
      });
    }
    if (url.pathname === "/pipeline/runs/page") return json(response, 200, page([state.run]));
    if (url.pathname === "/pipeline/run/async" && method === "POST") return json(response, 202, { runId: "run-e2e-pipeline" });
    if (/^\/pipeline\/runs\/[^/]+\/logs\/page$/.test(url.pathname)) {
      const offset = Number(url.searchParams.get("offset") || 0);
      return json(response, 200, page(offset ? [] : [{ ts: nowIso(), level: "info", step: "post_generation", message: "Fixture pipeline completed" }]));
    }
    if (/^\/pipeline\/runs\/[^/]+\/trace$/.test(url.pathname)) {
      return json(response, 200, {
        run: { ...state.run, counts: { ingested: 3, normalized: 3, duplicates: 1, selected: 1, errors: 1 } },
        stages: [{ id: "ingestion", status: "attention", durationMs: 20, logCount: 1, warningCount: 1, errorCount: 0, logs: [] }],
        advisories: [],
        aiRuns: [],
      });
    }
    if (/^\/pipeline\/runs\/[^/]+\/output$/.test(url.pathname)) {
      return json(response, 200, { run: { ...state.run, id: "run-e2e-pipeline", status: "success" }, post: null, selectedArticles: [], newsletter: null });
    }
    if (/^\/pipeline\/runs\/[^/]+$/.test(url.pathname)) {
      return json(response, 200, { ...state.run, id: "run-e2e-pipeline", status: "success", errorsCount: 0 });
    }

    if (url.pathname === "/scraper-improvements/proposals/page") {
      const proposals = showProposals ? state.proposals : [];
      return json(response, 200, { ...page(proposals), workflowSummary: workflowSummary(proposals) });
    }
    const proposalDecision = url.pathname.match(/^\/scraper-improvements\/proposals\/([^/]+)\/decision$/);
    if (proposalDecision && method === "PATCH") {
      const proposal = state.proposals.find((item) => item.id === decodeURIComponent(proposalDecision[1]));
      if (!proposal) return json(response, 404, { detail: "proposal_not_found" });
      proposal.status = body?.decision === "approve" ? "approved_for_sandbox" : "rejected";
      proposal.decisionReason = body?.reason || "";
      proposal.workflow = { ...proposal.workflow, state: proposal.status, canApproveForSandbox: false };
      proposal.implementation = body?.decision === "approve"
        ? { status: "queued", requestId: "implementation-e2e" }
        : { status: "not_requested", requestId: null };
      return json(response, 200, proposal);
    }

    if (url.pathname === "/system/logs/page") {
      return json(response, 200, page([{ id: "log-e2e", ts: nowIso(), level: "warning", step: "ingestion", message: "Fixture warning" }]));
    }
    if (url.pathname === "/articles/page" || url.pathname === "/article-variants/page" || url.pathname === "/posted-news/page") {
      return json(response, 200, page([]));
    }
    if (url.pathname === "/newsletter/documents/page" || url.pathname === "/local-llm/runs/page" || url.pathname === "/local-llm/sessions/page") {
      return json(response, 200, page([]));
    }
    if (url.pathname === "/cpo-pricing-engine/source-configs") return json(response, 200, page([]));
    if (url.pathname === "/cpo-pricing-engine/pipeline/sources/plan") {
      return json(response, 200, { totalEnabledSources: 0, generatedAt: nowIso(), tenants: [], sourceConfigs: [] });
    }
    if (url.pathname === "/cpo-pricing-engine/results/latest" || url.pathname === "/cpo-pricing-engine/notifications") {
      return json(response, 200, page([]));
    }

    if (method === "GET") return json(response, 200, url.pathname.endsWith("/page") ? page([]) : {});
    return json(response, 200, { ok: true });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    baseUrl: `http://localhost:${port}`,
    requests,
    state,
    close: () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

function nowIso() {
  return new Date().toISOString();
}
