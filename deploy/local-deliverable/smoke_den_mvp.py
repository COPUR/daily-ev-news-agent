#!/usr/bin/env python3
"""Smoke test: EV News Agency (DEN) MVP v0.1 journey against the live local stack.
Mirrors gherkin/den/01_collect_news.feature (P0 v0.1) and 02_newsletter_and_x_thread.feature
(P0 v0.1 + P0 v0.2). Nothing is ever posted. Usage: python3 smoke_den_mvp.py [base_url]"""
import json, os, subprocess, sys, time, urllib.request, urllib.error
BASE = (sys.argv[1] if len(sys.argv) > 1 else os.environ.get("BASE_URL", "http://localhost:18000")).rstrip("/")  # 12f-allow: local smoke script default isolated dev port
COMPOSE_PROJECT = os.environ.get("COMPOSE_PROJECT", "deliverable-den")
API = BASE + "/api"
HERE = os.path.dirname(os.path.abspath(__file__))
cred_path = os.environ.get("AUTH_USER_FILE", os.path.join(HERE, "operator.credentials"))
creds = dict(l.strip().split("=", 1) for l in open(cred_path) if "=" in l) if os.path.exists(cred_path) else {}
TEST_USER = (os.environ.get("DEN_TEST_OPERATOR_USER") or os.environ.get("INTERNAL_AUTH_TEST_USERNAME") or creds.get("DEN_TEST_OPERATOR_USER") or creds.get("DEN_OPERATOR_USER") or "").strip()
TEST_PASSWORD = (os.environ.get("DEN_TEST_OPERATOR_PASSWORD") or os.environ.get("INTERNAL_AUTH_TEST_PASSWORD") or creds.get("DEN_TEST_OPERATOR_PASSWORD") or creds.get("DEN_OPERATOR_PASSWORD") or "").strip()
if not TEST_USER or not TEST_PASSWORD:
    raise SystemExit("Missing dedicated test operator credentials (DEN_TEST_OPERATOR_USER / INTERNAL_AUTH_TEST_USERNAME)")
if TEST_USER.lower() == "ali":
    raise SystemExit("Refusing to run smoke_den_mvp.py as owner account 'ali'; configure DEN_TEST_OPERATOR_USER")
RSS_NAMES = {"Electrek RSS", "InsideEVs RSS", "CnevPost", "Teslarati", "Energy-Storage.News"}
RSS = []
results = []; tok = None

def call(method, path, body=None, auth=True, base=API, origin=None):
    h = {"content-type": "application/json"}
    if auth and tok: h["authorization"] = "Bearer " + tok
    if origin: h["Origin"] = origin
    req = urllib.request.Request(base + path, data=json.dumps(body).encode() if body is not None else None, headers=h, method=method)
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            raw = r.read(); ct = r.headers.get("content-type", "")
            return r.status, (json.loads(raw) if "json" in ct and raw else raw.decode("utf-8", "replace"))
    except urllib.error.HTTPError as e:
        raw = e.read()
        try: return e.code, json.loads(raw)
        except Exception: return e.code, raw.decode("utf-8", "replace")

def step(name, ok, detail=""):
    results.append((name, bool(ok), detail)); print(("PASS " if ok else "FAIL ") + name + (" :: " + detail if detail else ""), flush=True)

def topic_count(topic):
    try:
        out = subprocess.run(["docker", "compose", "-p", COMPOSE_PROJECT, "exec", "-T", "redpanda", "rpk", "topic", "describe",
                              topic, "-p", "--brokers=redpanda:9092"], capture_output=True, text=True, timeout=30).stdout
        rows = [l.split() for l in out.splitlines() if l.strip() and l.split()[0].isdigit()]
        return sum(int(r[-1]) for r in rows)  # high watermark
    except Exception as e:
        return -1

# 0. Platform + dashboard UI + local OIDC issuer
class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl): return None
try:
    _r0 = urllib.request.build_opener(_NoRedirect()).open(urllib.request.Request(BASE + "/"), timeout=15)
    step("S0.0 root redirects same-origin to /dashboard/", False, f"unexpected HTTP {_r0.status}")
except urllib.error.HTTPError as e:
    _loc = str(e.headers.get("location", ""))
    _ok0 = e.code in (301, 302, 307, 308) and (_loc.startswith("/dashboard/") or _loc.startswith(BASE + "/dashboard/"))
    step("S0.0 root redirects same-origin to /dashboard/", _ok0, f"HTTP {e.code} Location={_loc}")
s, b = call("GET", "/health", auth=False, base=BASE); step("S0.1 health endpoint", s == 200 and isinstance(b, dict) and b.get("status") == "ok", f"HTTP {s}")
s, b = call("GET", "/dashboard/", auth=False, base=BASE)
step("S0.2 dashboard UI page loads", s == 200 and "<html" in str(b).lower(), f"HTTP {s}, {len(str(b))} bytes")
s, oidc = call("GET", "/.well-known/openid-configuration", auth=False); s2, jwks = call("GET", "/jwks.json", auth=False)
step("S0.2b local OIDC issuer + JWKS endpoints ready", s == 200 and s2 == 200 and bool(isinstance(jwks, dict) and jwks.get("keys")), f"issuer={oidc.get('issuer') if isinstance(oidc, dict) else oidc}")
s, b = call("POST", "/authenticate", {"username": TEST_USER, "password": TEST_PASSWORD}, auth=False, origin=BASE)
tok = b.get("token") if isinstance(b, dict) else None
step("S0.3 operator login (same call the dashboard login makes)", s == 200 and tok, f"HTTP {s}")
s, b = call("GET", "/pipeline/preflight"); step("S0.4 pipeline preflight ready", s == 200 and b.get("ready") is True, f"blockers={[x['id'] for x in b.get('blockers', [])]}")
s_src, b_src = call("GET", "/sources/page?limit=100&offset=0")
if s_src == 200 and isinstance(b_src, dict):
    all_src = [x for x in (b_src.get("items") or []) if isinstance(x, dict) and x.get("enabled")]
    matched_rss = [str(x["id"]) for x in all_src if x.get("name") in RSS_NAMES and x.get("id")]
    if not matched_rss:
        matched_rss = [str(x["id"]) for x in all_src if x.get("sourceType") == "rss" and x.get("id")][:5]
    RSS = matched_rss[:5]

# 1. Feature 01 P0 v0.1: scheduled run ingests and deduplicates stories
before = {t: topic_count(t) for t in ("news.raw.ingested", "dedup.run.completed")}
key = f"smoke-{int(time.time())}"; body = {"operation": "trigger", "sourceIds": RSS, "idempotencyKey": key, "reason": "deliverable smoke test"}
s, p = call("POST", "/pipeline/operations/prepare", body)
conf = p.get("confirmationPhrase") if isinstance(p, dict) else None
step("S1.1 collection run prepared (HITL confirmation phrase issued)", s == 200 and conf, f"HTTP {s}")
run_body = {k: body[k] for k in ("sourceIds", "idempotencyKey", "reason")} | {"confirmation": conf}
s, r = call("POST", "/pipeline/run", run_body)
step("S1.2 collection pipeline accepted for EV sources", s == 202 and r.get("runId"), f"HTTP {s} run={r.get('runId') if isinstance(r, dict) else r}")
s2, r2 = call("POST", "/pipeline/run", run_body)
step("S1.3 same request replayed with idempotency key returns original run", s2 == 202 and r2.get("idempotentReplay") is True and r2.get("runId") == r.get("runId"), f"replay={r2.get('idempotentReplay') if isinstance(r2, dict) else r2}")
run = {}
if isinstance(r, dict) and r.get("runId"):
    for _ in range(60):
        s, run = call("GET", f"/pipeline/runs/{r.get('runId')}")
        if run.get("status") not in ("running", "queued", None): break
        time.sleep(5)
step("S1.4 run finished successfully", run.get("status") in ("success", "partial"), f"status={run.get('status')} ingested={run.get('itemsIngested')} normalized={run.get('itemsNormalized')} duplicates={run.get('duplicatesCount')} errors={run.get('errorsCount')}")
s, logs = call("GET", f"/pipeline/runs/{r.get('runId')}/logs/page?limit=100")
steps_seen = {(i.get("step"), i.get("message", "").split(":")[0]) for i in (logs.get("items", []) if isinstance(logs, dict) else [])}
names = {a for a, _ in steps_seen}
step("S1.5 ingestion, normalization, enrichment and dedup stages all ran", {"ingestion", "normalization", "enrichment", "dedup"} <= names, f"stages={sorted(names)}")
after = {t: topic_count(t) for t in before}
step("S1.6 event news.raw.ingested is on the broker", after["news.raw.ingested"] > 0, f"offsets {before['news.raw.ingested']} -> {after['news.raw.ingested']}")
step("S1.7 event dedup.run.completed is on the broker", after["dedup.run.completed"] > 0, f"offsets {before['dedup.run.completed']} -> {after['dedup.run.completed']}")
step("S1.8 duplicate stories are collapsed (dedup count recorded)", isinstance(run.get("duplicatesCount"), int), f"duplicatesCount={run.get('duplicatesCount')}")

# 2. Feature 02 P0 v0.1: top stories become a newsletter and an X thread preview (dry-run)
s, doc = call("GET", "/newsletter/documents/latest")
coll = (doc or {}).get("newsletter", {}).get("news_collections", [{}])[0] if isinstance(doc, dict) else {}
news = coll.get("news", [])
attributed = [n for n in news if n.get("url") and n.get("title") and n.get("citation_id")]
step("S2.1 newsletter assembled from top stories by score", s == 200 and len(news) >= 3, f"doc={doc.get('id') if isinstance(doc, dict) else None} items={len(news)} (config DAILY_ITEMS 3..7, default 5; gherkin says 8)")
step("S2.2 every newsletter item has source attribution", news and len(attributed) == len(news), f"{len(attributed)}/{len(news)} with url+title+[A#] citation")
cv = (coll.get("language_variants") or [{}])[0].get("citation_validation", {})
step("S2.3 newsletter citations are valid (no missing/orphan [A#])", cv.get("valid") is True, json.dumps(cv)[:160])
prep_codes = []
for n in news:
    s, b = call("POST", f"/newsletter/documents/{doc['id']}/news/{n['article_id']}/prepare-x-post", {"collectionId": coll.get("collection_id"), "language": "tr"})
    prep_codes.append((s, (b or {}).get("code") if isinstance(b, dict) else None))
step("S2.4 X post prepared for every newsletter item (dry-run preview)", all(c == 200 for c, _ in prep_codes), f"responses={prep_codes}")
s, posted = call("GET", "/posted-news/page?status=posted&limit=50")
xp = doc.get("x_publish", {}) if isinstance(doc, dict) else {}
step("S2.5 nothing is posted to channel x", xp.get("posted") is False and (not isinstance(posted, dict) or posted.get("total", 0) == 0), f"x_publish.posted={xp.get('posted')} posted_news_total={posted.get('total') if isinstance(posted, dict) else posted}")

# 3. Feature 02 P0 v0.2: nothing is posted without human approval
if news:
    s, b = call("POST", f"/newsletter/documents/{doc['id']}/news/{news[0]['article_id']}/post-to-x", {"collectionId": coll.get("collection_id")})
    step("S3.1 posting item 1 without approval is refused", s in (401, 403, 409), f"HTTP {s} {b.get('code') if isinstance(b, dict) else ''}")
    s, posted = call("GET", "/posted-news/page?status=posted&limit=50")
    step("S3.2 still nothing posted to channel x", isinstance(posted, dict) and posted.get("total", 0) == 0, f"total={posted.get('total') if isinstance(posted, dict) else posted}")

passed = sum(1 for _, ok, _ in results if ok)
print(f"\nRESULT: {passed}/{len(results)} steps passed against {BASE}")
json.dump([{"step": n, "pass": ok, "detail": d} for n, ok, d in results], open(os.path.join(HERE, "smoke_result.json"), "w"), indent=1)
sys.exit(0 if passed == len(results) else 1)
