import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const baseUrl = String(process.env.BASE_URL || "http://localhost:18000").replace(/\/+$/, "");

function loadCredentials() {
  const envTestUser = String(process.env.DEN_TEST_OPERATOR_USER || process.env.INTERNAL_AUTH_TEST_USERNAME || "").trim();
  const envTestPass = String(process.env.DEN_TEST_OPERATOR_PASSWORD || process.env.INTERNAL_AUTH_TEST_PASSWORD || "").trim();
  if (envTestUser && envTestPass) {
    if (envTestUser.toLowerCase() === "ali") {
      throw new Error("Refusing to run live API regression as owner 'ali'; use dedicated DEN_TEST_OPERATOR_USER");
    }
    return { username: envTestUser, password: envTestPass };
  }
  const credFile = process.env.AUTH_USER_FILE || "";
  if (credFile && fs.existsSync(credFile)) {
    const raw = fs.readFileSync(credFile, "utf8");
    const parsed = {};
    for (const line of raw.split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m) parsed[m[1]] = m[2].replace(/^['"]|['"]$/g, "");
    }
    const user = String(parsed.DEN_TEST_OPERATOR_USER || parsed.DEN_OPERATOR_USER || parsed.username || "").trim();
    const pass = String(parsed.DEN_TEST_OPERATOR_PASSWORD || parsed.DEN_OPERATOR_PASSWORD || parsed.password || "").trim();
    if (user && pass) {
      if (user.toLowerCase() === "ali") {
        throw new Error("Refusing to run live API regression as owner 'ali'; configure DEN_TEST_OPERATOR_USER in AUTH_USER_FILE");
      }
      return { username: user, password: pass };
    }
  }
  const username = String(process.env.INTERNAL_AUTH_USERNAME || "").trim();
  const password = String(process.env.INTERNAL_AUTH_PASSWORD || "").trim();
  if (!username || !password) {
    throw new Error("Set DEN_TEST_OPERATOR_USER/DEN_TEST_OPERATOR_PASSWORD or INTERNAL_AUTH_TEST_USERNAME/INTERNAL_AUTH_TEST_PASSWORD to run live API regression");
  }
  if (username.toLowerCase() === "ali") {
    throw new Error("Refusing to run live API regression as owner 'ali'; use dedicated test operator identity");
  }
  return { username, password };
}

async function httpJson(urlPath, { method = "GET", body, token, redirect = "follow", origin } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (origin) headers.Origin = origin;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    redirect,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, headers: res.headers, body: json };
}

async function run() {
  const results = [];
  const check = async (name, fn) => {
    const t0 = Date.now();
    await fn();
    results.push({ name, status: "PASS", ms: Date.now() - t0 });
    console.log(`[PASS] ${name} (${Date.now() - t0}ms)`);
  };

  await check("1. Same-origin dashboard redirect stays on BASE_URL", async () => {
    const res = await fetch(`${baseUrl}/`, { redirect: "manual" });
    assert.ok([301, 302, 307, 308].includes(res.status), `Expected redirect on /, got ${res.status}`);
    const location = res.headers.get("location") || "";
    const resolved = new URL(location, `${baseUrl}/`);
    assert.equal(resolved.origin, new URL(baseUrl).origin, `Cross-origin redirect detected: ${resolved.href}`);
    assert.equal(resolved.pathname, "/dashboard/");

    const dash = await fetch(`${baseUrl}/dashboard/`);
    assert.equal(dash.status, 200);
  });

  await check("2. Health, readiness, local OIDC discovery & JWKS endpoints", async () => {
    const h = await httpJson("/api/health");
    assert.equal(h.status, 200);
    assert.equal(h.body?.status, "ok");

    const r = await httpJson("/api/ready");
    assert.equal(r.status, 200);
    assert.equal(r.body?.status, "ready");

    const oidc = await httpJson("/api/.well-known/openid-configuration");
    assert.equal(oidc.status, 200);
    assert.ok(oidc.body?.issuer, "Missing issuer in OIDC metadata");
    assert.ok(oidc.body?.jwks_uri, "Missing jwks_uri in OIDC metadata");

    const jwks = await httpJson("/api/jwks.json");
    assert.equal(jwks.status, 200);
    assert.ok(Array.isArray(jwks.body?.keys) && jwks.body.keys.length >= 1, "Expected RS256 public JWK");
  });

  await check("3. Unauthenticated admin & mutation routes fail closed (401 Bearer + passkey)", async () => {
    for (const [method, urlPath] of [
      ["POST", "/api/sources"],
      ["POST", "/api/pipeline/run/async"],
      ["GET", "/api/system/secrets"],
    ]) {
      const res = await httpJson(urlPath, { method, body: method === "POST" ? {} : undefined });
      assert.equal(res.status, 401, `Expected 401 on ${method} ${urlPath}, got ${res.status}`);
      assert.ok(
        String(res.headers.get("www-authenticate") || "").includes("Bearer"),
        `Expected WWW-Authenticate Bearer on ${method} ${urlPath}`,
      );
      assert.ok(
        JSON.stringify(res.body).toLowerCase().includes("passkey"),
        `Expected passkey guidance on ${method} ${urlPath}`,
      );
    }

    const forged = await httpJson("/api/system/secrets", { token: "forged.invalid.jwt" });
    assert.equal(forged.status, 401);
  });

  let token = "";
  const creds = loadCredentials();

  await check("4. Unified Bearer authentication via /api/authenticate", async () => {
    const auth = await httpJson("/api/authenticate", { method: "POST", body: creds });
    assert.equal(auth.status, 200, `Login failed: ${auth.status}`);
    assert.equal(auth.body?.tokenType, "Bearer");
    assert.ok(auth.body?.token, "Missing Bearer token");
    token = auth.body.token;

    const passkeyStatus = await httpJson("/api/auth/passkeys/status", { origin: baseUrl });
    assert.equal(passkeyStatus.status, 200);
  });

  await check("5. Sources CRUD, toggle, list, and cleanup (authenticated)", async () => {
    const suffix = Date.now();
    const createRes = await httpJson("/api/sources", {
      method: "POST",
      token,
      body: {
        name: `Regression Test Source ${suffix}`,
        sourceType: "rss",
        enabled: false,
        priority: 999,
        pollingMinutes: 1440,
        tags: ["regression"],
        config: { feedUrl: "https://electrek.co/feed/" },
      },
    });
    assert.ok([200, 201].includes(createRes.status), `Expected 200/201 creating source, got ${createRes.status}: ${JSON.stringify(createRes.body)}`);
    const id = createRes.body?.id;
    assert.ok(id, "Created source missing id");

    try {
      const putRes = await httpJson(`/api/sources/${encodeURIComponent(id)}`, {
        method: "PUT",
        token,
        body: {
          name: `Regression Test Source Updated ${suffix}`,
          sourceType: "rss",
          enabled: false,
          priority: 998,
          pollingMinutes: 720,
          tags: ["regression", "updated"],
          config: { feedUrl: "https://electrek.co/feed/" },
        },
      });
      assert.equal(putRes.status, 200, `Expected 200 updating source, got ${putRes.status}`);

      const toggleRes = await httpJson(`/api/sources/${encodeURIComponent(id)}/toggle?enabled=true`, {
        method: "POST",
        token,
        body: {},
      });
      assert.equal(toggleRes.status, 200);
      assert.equal(toggleRes.body?.enabled, true);

      const listRes = await httpJson("/api/sources/page?limit=50&offset=0", { token });
      assert.equal(listRes.status, 200);
      assert.ok(Array.isArray(listRes.body?.items), "Expected items array in /api/sources/page");
      for (const stale of listRes.body.items) {
        if (String(stale.name || "").startsWith("Regression Test Source") && stale.id !== id) {
          await httpJson(`/api/sources/${encodeURIComponent(stale.id)}`, { method: "DELETE", token });
        }
      }
    } finally {
      const delRes = await httpJson(`/api/sources/${encodeURIComponent(id)}`, { method: "DELETE", token });
      assert.equal(delRes.status, 200, `Cleanup delete failed: ${delRes.status}`);
    }
  });

  await check("6. Pipeline preflight, prepare (>15 sources cap), confirmation refusal & stage trace", async () => {
    const preflight = await httpJson("/api/pipeline/preflight", { token });
    assert.equal(preflight.status, 200);
    assert.equal(preflight.body?.ready, true, `Preflight not ready: ${JSON.stringify(preflight.body)}`);

    const prepare = await httpJson("/api/pipeline/operations/prepare", {
      method: "POST",
      token,
      body: {
        operation: "trigger",
        idempotencyKey: `reg-live-${Date.now()}`,
        reason: "Addendum 2 live API regression verification",
      },
    });
    // Either succeeds (200) or reports cooldown/active run (409); must NOT fail with pipeline_source_limit!
    assert.ok([200, 409].includes(prepare.status), `Unexpected prepare status ${prepare.status}: ${JSON.stringify(prepare.body)}`);
    assert.notEqual(prepare.body?.code, "pipeline_source_limit", "Source cap regression: blocked on active sources count!");

    const badConfirm = await httpJson("/api/pipeline/run/async", {
      method: "POST",
      token,
      body: {
        idempotencyKey: `reg-bad-${Date.now()}`,
        reason: "Should refuse bad confirmation",
        confirmation: "WRONG_CONFIRMATION",
      },
    });
    assert.equal(badConfirm.status, 409);

    const runs = await httpJson("/api/pipeline/runs/page?limit=5&offset=0", { token });
    assert.equal(runs.status, 200);
    assert.ok(Array.isArray(runs.body?.items) && runs.body.items.length >= 1, "Expected at least 1 persisted pipeline run");

    const latestRunId = runs.body.items[0].id || runs.body.items[0]._id;
    const trace = await httpJson(`/api/pipeline/runs/${encodeURIComponent(latestRunId)}/trace`, { token });
    assert.equal(trace.status, 200);
    const stageIds = (trace.body?.stages || []).map((s) => s.id);
    for (const reqStage of ["ingestion", "normalization", "enrichment", "dedup", "post_generation", "turkish_news"]) {
      assert.ok(stageIds.includes(reqStage), `Missing stage ${reqStage} in run trace`);
    }
  });

  await check("7. Newsletter documents, citations, HITL safety (409) & X dry-run preview", async () => {
    const latest = await httpJson("/api/newsletter/documents/latest", { token });
    assert.equal(latest.status, 200);
    const doc = latest.body;
    assert.ok(doc?.id, "Expected newsletter document id");

    const xStatus = await httpJson("/api/oauth/x/status", { token });
    assert.equal(xStatus.status, 200);
    assert.equal(xStatus.body?.dryRun, true, `Expected dryRun=true on /api/oauth/x/status`);
    assert.equal(xStatus.body?.publishMode, "dry-run");

    const col = doc.newsletter?.news_collections?.[0];
    const firstArticle = col?.news?.[0];
    if (firstArticle?.id || firstArticle?.article_id) {
      const articleId = String(firstArticle.article_id || firstArticle.id);
      const directPost = await httpJson(
        `/api/newsletter/documents/${encodeURIComponent(doc.id)}/news/${encodeURIComponent(articleId)}/post-to-x`,
        { method: "POST", token, body: {} },
      );
      assert.equal(directPost.status, 409, "Direct post-to-x without HITL prepare/approve must refuse with 409");

      const preview = await httpJson(
        `/api/newsletter/documents/${encodeURIComponent(doc.id)}/news/${encodeURIComponent(articleId)}/prepare-x-post`,
        { method: "POST", token, body: { collectionId: col.collection_id, language: "tr" } },
      );
      assert.equal(preview.status, 200, `Dry-run X preview failed: ${JSON.stringify(preview.body)}`);
      assert.equal(preview.body?.xPreflight?.dryRun, true);
    }

    const variants = await httpJson("/api/article-variants/page?limit=5&offset=0", { token });
    assert.equal(variants.status, 200);
  });

  await check("8. Session revocation via /api/logout invalidates old Bearer token", async () => {
    const logout = await httpJson("/api/logout", { method: "POST", token, body: {} });
    assert.equal(logout.status, 200);

    const afterLogout = await httpJson("/api/system/secrets", { token });
    assert.equal(afterLogout.status, 401, "Revoked token must return 401 after logout");
  });

  console.log(`\nLIVE API REGRESSION: ${results.length}/${results.length} PASS against ${baseUrl}`);
}

run().catch((err) => {
  console.error("LIVE API REGRESSION FAILED:", err);
  process.exit(1);
});
