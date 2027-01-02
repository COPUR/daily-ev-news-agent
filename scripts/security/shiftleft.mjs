#!/usr/bin/env node
// Shift-left CVE gate, Node port for repos that ban Python (DEN, the owner 9 Dec 2026 09:37: do not loosen DEN's Python ban).
// Same contract as scripts/security/shiftleft.py in the other repos: same subcommands, JSON shapes, exit codes
// (0 pass/skipped, 1 blocked, 2 error/incomplete, fail closed) and the same single configuration (shift-left-init.sh).
// Node >= 20, no npm dependencies. Free tools only: osv-scanner, gitleaks, trivy, kind, kubectl, helm, foxguard, 0security.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";
import cp from "node:child_process";
// process launcher bound from the module object (an argv list, shell:false; validated by validateArgv)
const spawnProcess = cp.spawnSync;

const SEV_ORDER = ["CRITICAL", "HIGH", "MEDIUM", "LOW", "UNKNOWN"];
const VALID_BLOCK = ["CRITICAL", "HIGH", "MEDIUM", "LOW"];
export const DEFAULTS = {
  SHIFT_LEFT_DEP_BLOCK: "CRITICAL,HIGH",
  SHIFT_LEFT_IMAGE_BLOCK: "CRITICAL",
  SHIFT_LEFT_K8S_BLOCK: "CRITICAL",
  SHIFT_LEFT_CODE_BLOCK: "CRITICAL",
  SHIFT_LEFT_AGENT_CONFIG_BLOCK: "CRITICAL,HIGH",
  SHIFT_LEFT_BASELINE: ".security/cve-baseline.json",
  SHIFT_LEFT_OSV_DB: "~/.cache/shift-left/osv-db",
  SHIFT_LEFT_TIMEOUT: "60",
  SHIFT_LEFT_OSV_RESOLVE: "false",
  SHIFT_LEFT_IMAGES: "",
  SHIFT_LEFT_PREBUILD: "",
  SHIFT_LEFT_K8S_PATHS: "",
  SHIFT_LEFT_K8S_SCANNERS: "misconfig",
  SHIFT_LEFT_MAC_GUARD: "~/grok-handover/tools/mac_guard.sh",
  SHIFT_LEFT_TOOLS_DIR: "~/.cache/shift-left/bin",
  SHIFT_LEFT_OSV_BIN: "osv-scanner", SHIFT_LEFT_GITLEAKS_BIN: "gitleaks", SHIFT_LEFT_TRIVY_BIN: "trivy",
  SHIFT_LEFT_KIND_BIN: "kind", SHIFT_LEFT_KUBECTL_BIN: "kubectl", SHIFT_LEFT_HELM_BIN: "helm",
  SHIFT_LEFT_KOMPOSE_BIN: "kompose", SHIFT_LEFT_DOCKER_BIN: "docker",
  SHIFT_LEFT_FOXGUARD_BIN: "foxguard", SHIFT_LEFT_ZEROSEC_BIN: "0security",
};
const SKIP_DIRS = new Set([".git", "node_modules", "vendor", "build", "dist", "target", ".gradle", ".venv", "venv", "__pycache__",
  ".next", "coverage", "out", ".idea", ".terraform"]);
const LOCKFILES = new Set(["package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "requirements.txt", "poetry.lock",
  "Pipfile.lock", "uv.lock", "pdm.lock", "go.mod", "Cargo.lock", "gradle.lockfile", "pom.xml", "composer.lock",
  "Gemfile.lock", "mix.lock", "pubspec.lock", "packages.lock.json"]);
const MINIMAL = /(distroless|chainguard|wolfi|scratch|alpine|-slim|slim-|ubi-minimal|ubi-micro|busybox|static)/i;
const MASK = [/github_pat_[A-Za-z0-9_]{20,}/g, /gh[pousr]_[A-Za-z0-9]{20,}/g, /AKIA[0-9A-Z]{16}/g,
  /((?:password|passwd|secret|token|api[_-]?key)\s*[=:]\s*)\S+/gi];
export const SHELL_INTERPRETERS = new Set(["sh", "bash", "zsh", "dash", "ksh", "csh", "tcsh", "fish", "ash", "busybox", "env", "xargs",
  "eval", "cmd", "cmd.exe", "powershell", "powershell.exe", "pwsh"]);

export class ConfigError extends Error {}
export class ScanError extends Error {}

export function mask(text) {
  text = String(text);
  for (const p of MASK) text = text.replace(p, (...a) => (typeof a[a.length - 3] === "string" && p.source.startsWith("((") ? a[1] : "") + "***MASKED***");
  return text;
}
const expanduser = (p) => (p === "~" || p.startsWith("~/") ? path.join(os.homedir(), p.slice(1)) : p);
const readText = (p) => fs.readFileSync(p, "utf8");
const exists = (p) => fs.existsSync(p);
const basename = (p) => path.posix.basename(String(p).replace(/\\/g, "/"));

// ---------------------------------------------------------------- config (single loader)
function sevs(name, raw) {
  const vals = raw.split(",").map((v) => v.trim().toUpperCase()).filter(Boolean);
  if (!vals.length || vals.some((v) => !VALID_BLOCK.includes(v)))
    throw new ConfigError(`${name} must be a comma list of (${VALID_BLOCK.map((v) => `'${v}'`).join(", ")}), got '${raw}'`);
  return vals;
}

export function shlexSplit(s) {
  // POSIX-like word split with single/double quotes and backslashes (enough for prebuild commands)
  const out = [];
  let cur = "", inWord = false, q = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q === "'") { if (ch === "'") q = null; else cur += ch; continue; }
    if (q === '"') {
      if (ch === '"') q = null;
      else if (ch === "\\" && i + 1 < s.length && '"\\$`'.includes(s[i + 1])) cur += s[++i];
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') { q = ch; inWord = true; continue; }
    if (ch === "\\" && i + 1 < s.length) { cur += s[++i]; inWord = true; continue; }
    if (/\s/.test(ch)) { if (inWord) { out.push(cur); cur = ""; inWord = false; } continue; }
    cur += ch; inWord = true;
  }
  if (q) throw new ValueError("No closing quotation");
  if (inWord) out.push(cur);
  return out;
}
class ValueError extends Error {}

// ---------------------------------------------------------------- runners (command-injection guard)
export function validateArgv(cmd) {
  if (!Array.isArray(cmd) || !cmd.length || !cmd.every((x) => typeof x === "string"))
    throw new TypeError("command must be a non-empty argv list of str");
  const prog = cmd[0];
  if (!prog.trim() || prog.includes("\0") || prog.includes("\n") || /\s/.test(prog))
    throw new ValueError("program must be a single executable path");
  if (cmd.slice(1).some((a) => a.includes("\0"))) throw new ValueError("arguments must not contain NUL");
  if (SHELL_INTERPRETERS.has(basename(prog).toLowerCase()))
    throw new ValueError(`shell interpreters and launchers are not allowed: ${basename(prog)}`);
  return [...cmd];
}

export function defaultRun(cmd, { env = undefined, cwd = undefined, timeout = undefined, input = undefined } = {}) {
  const argv = validateArgv(cmd);
  const [exe, ...args] = argv;
  const r = spawnProcess(exe, args, { shell: false, encoding: "utf8", env, cwd, timeout: timeout ? timeout * 1000 : undefined,
    input, maxBuffer: 1024 * 1024 * 512 });
  if (r.error && r.error.code === "ETIMEDOUT") throw r.error;
  if (r.error && r.status === null && r.error.code !== "ETIMEDOUT") {
    // e.g. ENOENT: python raises; behave as an error exit so callers fail closed
    return [127, r.stdout || "", String(r.error.message || r.error)];
  }
  return [r.status === null ? 124 : r.status, r.stdout || "", r.stderr || ""];
}
const call = (run, cmd, opts = {}) => run(cmd, opts);

export function loadConfig(env = null) {
  env = env === null ? process.env : env;
  const v = {};
  for (const [k, d] of Object.entries(DEFAULTS)) v[k] = Object.prototype.hasOwnProperty.call(env, k) ? env[k] : d;
  if (!/^\s*[+-]?\d+\s*$/.test(v.SHIFT_LEFT_TIMEOUT)) throw new ConfigError("SHIFT_LEFT_TIMEOUT must be an integer (seconds)");
  const timeout = parseInt(v.SHIFT_LEFT_TIMEOUT, 10);
  if (!(timeout >= 1 && timeout <= 3600)) throw new ConfigError("SHIFT_LEFT_TIMEOUT must be within 1..3600");
  const resolve = v.SHIFT_LEFT_OSV_RESOLVE.trim().toLowerCase();
  if (!["true", "false"].includes(resolve)) throw new ConfigError("SHIFT_LEFT_OSV_RESOLVE must be true or false");
  const images = [];
  for (const item of v.SHIFT_LEFT_IMAGES.split(";").map((x) => x.trim()).filter(Boolean)) {
    const m = /^([A-Za-z0-9._-]+)=([^:]+):(.+)$/.exec(item);
    if (!m) throw new ConfigError(`SHIFT_LEFT_IMAGES entry must be name=context:dockerfile, got '${item}'`);
    images.push({ name: m[1], context: m[2], dockerfile: m[3] });
  }
  const scanners = v.SHIFT_LEFT_K8S_SCANNERS.split(",").map((s) => s.trim()).filter(Boolean);
  if (!scanners.length || scanners.some((s) => !["misconfig", "vuln"].includes(s)))
    throw new ConfigError("SHIFT_LEFT_K8S_SCANNERS must be misconfig and/or vuln");
  const bins = {};
  for (const k of Object.keys(DEFAULTS)) if (k.endsWith("_BIN")) bins[k.slice("SHIFT_LEFT_".length, -"_BIN".length).toLowerCase()] = v[k];
  const prebuild = v.SHIFT_LEFT_PREBUILD.trim();
  let prebuild_argv = [];
  if (prebuild) {
    try { prebuild_argv = validateArgv(shlexSplit(prebuild)); }
    catch (e) { throw new ConfigError(`SHIFT_LEFT_PREBUILD is not an allowed argv command: ${e.message}`); }
  }
  return { dep_block: sevs("SHIFT_LEFT_DEP_BLOCK", v.SHIFT_LEFT_DEP_BLOCK),
    image_block: sevs("SHIFT_LEFT_IMAGE_BLOCK", v.SHIFT_LEFT_IMAGE_BLOCK),
    k8s_block: sevs("SHIFT_LEFT_K8S_BLOCK", v.SHIFT_LEFT_K8S_BLOCK),
    code_block: sevs("SHIFT_LEFT_CODE_BLOCK", v.SHIFT_LEFT_CODE_BLOCK),
    agent_config_block: sevs("SHIFT_LEFT_AGENT_CONFIG_BLOCK", v.SHIFT_LEFT_AGENT_CONFIG_BLOCK),
    baseline: v.SHIFT_LEFT_BASELINE, osv_resolve: resolve === "true", osv_db: expanduser(v.SHIFT_LEFT_OSV_DB), timeout,
    images, prebuild, prebuild_argv, k8s_paths: v.SHIFT_LEFT_K8S_PATHS.split(",").map((p) => p.trim()).filter(Boolean),
    k8s_scanners: scanners, tools_dir: expanduser(v.SHIFT_LEFT_TOOLS_DIR), mac_guard: expanduser(v.SHIFT_LEFT_MAC_GUARD), bins };
}

export function defaultGuard(c) {
  if (!exists(c.mac_guard)) return { ok: true, reason: "no mac_guard on this host" };
  const [rc, out] = defaultRun([c.mac_guard], { timeout: 60 });
  try {
    const lines = out.trim().split("\n");
    return JSON.parse(lines[lines.length - 1]);
  } catch { return { ok: rc === 0, reason: "unparsed" }; }
}

// ---------------------------------------------------------------- severities, findings, baseline
export function severityFromScore(score) {
  if (score === null || score === undefined || String(score).trim() === "") return "UNKNOWN";
  const s = Number(score);
  if (!Number.isFinite(s)) return "UNKNOWN";
  return s >= 9 ? "CRITICAL" : s >= 7 ? "HIGH" : s >= 4 ? "MEDIUM" : s > 0 ? "LOW" : "UNKNOWN";
}
function normSev(s) {
  s = String(s || "").toUpperCase();
  if (s === "MODERATE") return "MEDIUM";
  return SEV_ORDER.includes(s) ? s : "UNKNOWN";
}
function worst(sevs) {
  sevs = [...sevs];
  if (!sevs.length) return "UNKNOWN";
  return sevs.reduce((a, b) => (SEV_ORDER.indexOf(b) < SEV_ORDER.indexOf(a) ? b : a));
}

export function parseOsv(text) {
  if (!text.trim()) return [];
  let doc;
  try { doc = JSON.parse(text); } catch (e) { throw new ValueError(`not osv-scanner JSON: ${e.message}`); }
  const out = [];
  for (const res of doc.results || []) {
    const src = basename((res.source || {}).path || "");
    for (const p of res.packages || []) {
      const pk = p.package;
      const dbsev = {};
      for (const v of p.vulnerabilities || []) dbsev[v.id] = normSev((v.database_specific || {}).severity);
      for (const grp of p.groups || []) {
        const ids = [...grp.ids].sort();
        let sev = severityFromScore(grp.max_severity);
        if (sev === "UNKNOWN") sev = worst(ids.filter((i) => i in dbsev).map((i) => dbsev[i]));
        const main = ids.find((i) => i.startsWith("GHSA-")) ?? ids[0];
        out.push({ key: `osv:${pk.ecosystem}/${pk.name}@${pk.version}|${main}`, id: main, ids, package: pk.name, version: pk.version,
          ecosystem: pk.ecosystem, severity: sev, source: src });
      }
    }
  }
  return out;
}

export function evaluate(findings, block, baselineKeys) {
  const known = findings.filter((f) => baselineKeys.has(f.key));
  const nw = findings.filter((f) => !baselineKeys.has(f.key));
  const blocking = nw.filter((f) => block.includes(f.severity));
  const recorded = nw.filter((f) => !block.includes(f.severity));
  return { verdict: blocking.length ? "block" : "pass", blocking, known, recorded };
}

export function loadBaseline(p) {
  if (!exists(p)) return new Set();
  return new Set((JSON.parse(readText(p)).entries || []).map((e) => e.key));
}

function pyTimestamp(d = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` +
    `${sign}${pad(Math.floor(Math.abs(off) / 60))}${pad(Math.abs(off) % 60)}`;
}
const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export function writeBaseline(p, findings, note) {
  const old = exists(p) ? JSON.parse(readText(p)).entries : [];
  const entries = new Map();
  for (const e of old) entries.set(e.key, e);
  for (const f of findings) if (!entries.has(f.key)) entries.set(f.key, { key: f.key, severity: f.severity ?? "UNKNOWN" });
  const rows = [...entries.values()].sort((a, b) => {
    const ia = SEV_ORDER.includes(a.severity) ? SEV_ORDER.indexOf(a.severity) : 9;
    const ib = SEV_ORDER.includes(b.severity) ? SEV_ORDER.indexOf(b.severity) : 9;
    return ia - ib || cmpStr(a.key, b.key);
  });
  const counts = {};
  for (const e of rows) counts[e.severity] = (counts[e.severity] || 0) + 1;
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify({ version: 1, note, generated: pyTimestamp(),
    policy: "listed findings are known debt; anything NOT listed blocks at its threshold", counts, entries: rows }, null, 1) + "\n");
  return rows.length;
}

// ---------------------------------------------------------------- dependencies (osv-scanner)
function* walk(root) {
  root = path.resolve(root);
  const stack = [root];
  while (stack.length) {
    const dp = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dp, { withFileTypes: true }); } catch { continue; }
    const dirs = entries.filter((e) => e.isDirectory() && !SKIP_DIRS.has(e.name)).map((e) => e.name).sort();
    const files = entries.filter((e) => e.isFile()).map((e) => e.name).sort();
    for (const f of files) yield [path.relative(root, path.join(dp, f)).split(path.sep).join("/"), f];
    for (const d of dirs.reverse()) stack.push(path.join(dp, d));
  }
}
export function findLockfiles(root) {
  return [...walk(root)].filter(([, f]) => LOCKFILES.has(f)).map(([rel]) => rel).sort(cmpStr);
}

export function osvScan(root, paths, c, run = defaultRun) {
  if (!paths.length) return [];
  fs.mkdirSync(c.osv_db, { recursive: true });
  const cmd = [c.bins.osv, "scan", "source", "--offline-vulnerabilities", "--download-offline-databases", "--format", "json"];
  if (!c.osv_resolve) cmd.push("--no-resolve");
  for (const p of paths) cmd.push("-L", p);
  const env = { ...process.env, OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY: c.osv_db };
  const [rc, out, err] = call(run, cmd, { env, cwd: String(root), timeout: c.timeout * 5 });
  if (rc === 128) return [];
  if (![0, 1].includes(rc)) throw new ScanError(`osv-scanner rc=${rc}: ${mask(err.slice(-300))}`);
  return parseOsv(out);
}

export function lockfileFor(ecosystem, name, version) {
  const eco = ecosystem.toLowerCase();
  if (!name || !version) throw new ValueError("package name and version are required");
  if (eco === "npm") {
    const doc = { name: "precheck", version: "0.0.0", lockfileVersion: 3, requires: true,
      packages: { "": { name: "precheck", version: "0.0.0", dependencies: { [name]: version } }, [`node_modules/${name}`]: { version } } };
    return ["package-lock.json", JSON.stringify(doc, null, 1)];
  }
  if (["pypi", "pip", "python"].includes(eco)) return ["requirements.txt", `${name}==${version}\n`];
  if (["go", "golang"].includes(eco)) {
    const v = version.startsWith("v") ? version : "v" + version;
    return ["go.mod", `module precheck\n\ngo 1.22\n\nrequire ${name} ${v}\n`];
  }
  if (["maven", "gradle"].includes(eco)) {
    if (!name.includes(":")) throw new ValueError("maven packages are group:artifact");
    return ["gradle.lockfile", `${name}:${version}=compileClasspath,runtimeClasspath\nempty=\n`];
  }
  if (["cargo", "crates.io", "rust"].includes(eco))
    return ["Cargo.lock", `version = 3\n\n[[package]]\nname = "${name}"\nversion = "${version}"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n`];
  throw new ValueError(`unsupported ecosystem '${ecosystem}' (npm, PyPI, Go, Maven, cargo)`);
}

export function precheck(ecosystem, name, version, c, run = defaultRun) {
  const [fname, body] = lockfileFor(ecosystem, name, version);
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "sl-pre-"));
  try {
    fs.writeFileSync(path.join(d, fname), body);
    const ev = evaluate(osvScan(d, [fname], c, run), c.dep_block, new Set());
    return { package: `${ecosystem}:${name}@${version}`, ...ev };
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
}

// ---------------------------------------------------------------- secrets + pre-push
export function gitleaksRange(repo, rng, c, run = defaultRun) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "sl-gl-"));
  try {
    const rep = path.join(d, "r.json");
    const cmd = [c.bins.gitleaks, "git", "--log-opts", rng, "--redact", "--no-banner", "--exit-code", "2", "--report-format", "json",
      "--report-path", rep, String(repo)];
    const [rc, , err] = call(run, cmd, { timeout: c.timeout * 2 });
    if (rc === 0) return { leaks: 0, rules: [] };
    if (rc !== 2) throw new ScanError(`gitleaks rc=${rc}: ${mask(err.slice(-300))}`);
    const leaks = JSON.parse(readText(rep) || "[]");
    return { leaks: leaks.length, rules: leaks.map((x) => `${x.RuleID}@${x.File}`) };
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
}

const splitWs = (line) => line.split(/\s+/).filter(Boolean);
export function parsePrepush(stdinText) {
  const zero = "0".repeat(40);
  const out = [];
  for (const line of stdinText.split(/\r?\n/)) {
    const parts = splitWs(line);
    if (parts.length !== 4 || parts[1] === zero) continue;
    out.push(parts[3] === zero ? `${parts[1]} --not --remotes` : `${parts[3]}..${parts[1]}`);
  }
  return out;
}
export function parsePushes(stdinText) {
  const zero = "0".repeat(40);
  const out = [];
  for (const line of stdinText.split(/\r?\n/)) {
    const parts = splitWs(line);
    if (parts.length === 4 && parts[1] !== zero) out.push([parts[3] === zero ? null : parts[3], parts[1]]);
  }
  return out;
}
function gitOut(repo, ...args) {
  const r = spawnProcess("git", ["-C", String(repo), ...args], {
    encoding: "utf8",
    shell: false,
    maxBuffer: 32 * 1024 * 1024,
  });
  return r.status === 0 ? r.stdout.trim() : null;
}
export function pushBase(repo, remoteSha, localSha) {
  if (remoteSha && gitOut(repo, "cat-file", "-e", remoteSha + "^{commit}") !== null) return remoteSha;
  for (const ref of ["refs/remotes/origin/HEAD", "refs/remotes/origin/main", "refs/remotes/origin/master"]) {
    const mb = gitOut(repo, "merge-base", localSha, ref);
    if (mb) return mb;
  }
  return null;
}
function lockFindingsAt(repo, rev, paths, c, run) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "sl-rev-"));
  try {
    const present = [];
    for (const p of paths) {
      const body = gitOut(repo, "show", `${rev}:${p}`);
      if (body === null) continue;
      const dest = path.join(d, p);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, body + "\n");
      present.push(p);
    }
    return osvScan(d, present, c, run);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
}
export function introduced(repo, pushes, c, run) {
  const found = new Map();
  for (const [remoteSha, localSha] of pushes) {
    const base = pushBase(repo, remoteSha, localSha);
    const names = base ? gitOut(repo, "diff", "--name-only", base, localSha) : null;
    if (names === null) return null;
    const changed = names.split("\n").filter((n) => LOCKFILES.has(basename(n)) && !n.split("/").some((part) => SKIP_DIRS.has(part)));
    if (!changed.length) continue;
    const before = new Set(lockFindingsAt(repo, base, changed, c, run).map((f) => f.key));
    for (const f of lockFindingsAt(repo, localSha, changed, c, run)) if (!before.has(f.key)) found.set(f.key, f);
  }
  return [...found.values()];
}
export function prepush(repo, stdinText, c, run = defaultRun) {
  const t0 = Date.now();
  const secrets = [];
  for (const rng of parsePrepush(stdinText)) secrets.push(...gitleaksRange(repo, rng, c, run).rules);
  const pushes = parsePushes(stdinText);
  let intro = pushes.length ? introduced(repo, pushes, c, run) : null;
  const mode = intro !== null ? "introduced-by-push" : "worktree-vs-baseline";
  if (intro === null) intro = osvScan(repo, findLockfiles(repo), c, run);
  const deps = evaluate(intro, c.dep_block, loadBaseline(path.join(repo, c.baseline)));
  const reasons = [];
  if (secrets.length) reasons.push(`secrets in outgoing commits: ${secrets.length} (${secrets.slice(0, 5).join(", ")})`);
  if (deps.blocking.length) reasons.push(`new HIGH/CRITICAL dependency advisories: ${deps.blocking.length}`);
  return { verdict: reasons.length ? "block" : "pass", secrets: secrets.length, deps, dep_mode: mode, reasons,
    elapsed_s: Math.round((Date.now() - t0) / 10) / 100 };
}

// ---------------------------------------------------------------- base images
export function dockerfileBases(text) {
  const args = new Map(), stages = new Set(), out = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const n = i + 1;
    const line = lines[i].trim();
    let m = /^ARG\s+([A-Za-z_][A-Za-z0-9_]*)(?:=(\S+))?/i.exec(line);
    if (m) { if (!args.has(m[1])) args.set(m[1], (m[2] || "").replace(/^["']+|["']+$/g, "")); continue; }
    m = /^FROM\s+(.*)$/i.exec(line);
    if (!m) continue;
    const toks = m[1].split(/\s+/).filter((t) => t && !t.startsWith("--"));
    if (!toks.length) continue;
    const image = toks[0].replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (x, name) => (args.has(name) ? args.get(name) : x));
    if (toks.length >= 3 && toks[1].toLowerCase() === "as") stages.add(toks[2]);
    if (stages.has(image) && image !== toks[toks.length >= 3 ? 2 : 0]) continue;
    if (image.toLowerCase() === "scratch") { out.push({ line: n, image: "scratch", pinned: true, minimal: true }); continue; }
    out.push({ line: n, image, pinned: image.includes("@sha256:"), minimal: MINIMAL.test(image) });
  }
  return out;
}
export function findDockerfiles(root) {
  return [...walk(root)].filter(([, f]) => f === "Dockerfile" || f.startsWith("Dockerfile.") || f.endsWith(".Dockerfile")).map(([rel]) => rel).sort(cmpStr);
}
export function checkImages(root, baseline) {
  const files = findDockerfiles(root);
  const unpinned = [], nonmin = [];
  for (const rel of files) {
    for (const b of dockerfileBases(fs.readFileSync(path.join(root, rel), "utf8"))) {
      if (!b.pinned) unpinned.push(`unpinned:${rel}:${b.image}`);
      if (!b.minimal) nonmin.push(`${rel}:${b.image}`);
    }
  }
  const nw = unpinned.filter((k) => !baseline.has(k));
  return { verdict: nw.length ? "block" : "pass", dockerfiles: files, unpinned_new: nw,
    unpinned_known: unpinned.filter((k) => baseline.has(k)), non_minimal: nonmin };
}

// ---------------------------------------------------------------- trivy (image, sbom, k8s)
export function parseTrivy(text) {
  if (!text.trim()) return [];
  const doc = JSON.parse(text);
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) throw new ValueError("not a trivy JSON report");
  const groups = (doc.Results || []).map((r) => ["", r]);
  for (const res of doc.Resources || []) {
    const pre = `${res.Namespace ?? ""}/${res.Kind ?? ""}/${res.Name ?? ""}`;
    for (const r of res.Results || []) groups.push([pre, r]);
  }
  const out = [];
  for (const [pre, r] of groups) {
    for (const m of r.Misconfigurations || []) {
      if ((m.Status ?? "FAIL") === "FAIL")
        out.push({ key: `misconfig:${pre || (r.Target ?? "")}|${m.ID}`, id: m.ID, severity: normSev(m.Severity) });
    }
    for (const v of r.Vulnerabilities || []) {
      out.push({ key: `trivy:${v.PkgName}@${v.InstalledVersion ?? ""}|${v.VulnerabilityID}`, id: v.VulnerabilityID, package: v.PkgName,
        version: v.InstalledVersion ?? "", severity: normSev(v.Severity) });
    }
  }
  return out;
}
const sevCount = (fs_, s) => fs_.filter((f) => f.severity === s).length;

export function imageScan(root, c, baseline, outDir, run = defaultRun) {
  if (!c.images.length) return { verdict: "skipped", reason: "SHIFT_LEFT_IMAGES is empty", images: [], sboms: [] };
  fs.mkdirSync(outDir, { recursive: true });
  const res = [], sboms = [], blocking = [];
  let pre = "none";
  if (c.prebuild) {
    const [rc, , err] = call(run, [...c.prebuild_argv], { cwd: String(root), timeout: c.timeout * 30 });
    if (rc !== 0) throw new ScanError(`prebuild rc=${rc}: ${mask(err.slice(-300))}`);
    pre = "ok";
  }
  for (const im of c.images) {
    const tag = `shift-left-scan/${im.name}:local`;
    let [rc, , err] = call(run, [c.bins.docker, "build", "-q", "-t", tag, "-f", path.join(root, im.dockerfile), path.join(root, im.context)],
      { timeout: c.timeout * 30 });
    if (rc !== 0) throw new ScanError(`docker build ${im.name} rc=${rc}: ${mask(err.slice(-300))}`);
    let fs_;
    let ev;
    try {
      let out;
      [rc, out, err] = call(run, [c.bins.trivy, "image", "--quiet", "--format", "json", "--scanners", "vuln", tag], { timeout: c.timeout * 15 });
      if (rc !== 0) throw new ScanError(`trivy image ${im.name} rc=${rc}: ${mask(err.slice(-300))}`);
      fs_ = parseTrivy(out);
      ev = evaluate(fs_, c.image_block, baseline);
      blocking.push(...ev.blocking);
      const sb = path.join(outDir, `${im.name}.cdx.json`);
      const [sbomRc, , sbomErr] = call(run, [c.bins.trivy, "image", "--quiet", "--format", "cyclonedx", "--output", sb, tag], { timeout: c.timeout * 15 });
      if (sbomRc !== 0) throw new ScanError(`trivy cyclonedx ${im.name} rc=${sbomRc}: ${mask(sbomErr.slice(-300))}`);
      sboms.push(sb);
    } finally {
      call(run, [c.bins.docker, "image", "rm", "-f", tag], { timeout: 120 });
    }
    res.push({ name: im.name, critical: sevCount(fs_, "CRITICAL"), high: sevCount(fs_, "HIGH"), new_blocking: ev.blocking.map((f) => f.key), findings: fs_ });
  }
  return { verdict: blocking.length ? "block" : "pass", prebuild: pre, images: res, sboms };
}

// ---------------------------------------------------------------- 0security free modes in CI
export function zerosecDiff(root, base, c, baseline, run = defaultRun) {
  let [rc, out, err] = call(run, [c.bins.foxguard, "diff", base, ".", "--format", "json"], { cwd: String(root), timeout: c.timeout * 10 });
  if (![0, 1].includes(rc)) throw new ScanError(`foxguard rc=${rc}: ${mask(err.slice(-300))}`);
  const fj = JSON.parse(out || "{}");
  const fs_ = (Array.isArray(fj) ? fj : fj.findings || []).map((x) => ({ key: `foxguard:${x.rule_id}@${String(x.file ?? "").replace(/^(\.\/)+/, "")}`,
    severity: normSev(x.severity), line: x.line ?? null }));
  [rc, out, err] = call(run, [c.bins.zerosec, "sbom", "agent-config", ".", "--format", "json"], { cwd: String(root), timeout: c.timeout * 5 });
  if (![0, 1].includes(rc)) throw new ScanError(`0security agent-config rc=${rc}: ${mask(err.slice(-300))}`);
  const aj = JSON.parse(out || "{}");
  const ac = (Array.isArray(aj) ? aj : aj.findings || []).map((x) => ({ key: `agent-config:${x.ruleId}@${x.file}`, severity: normSev(x.severity) }));
  const e1 = evaluate(fs_, c.code_block, baseline), e2 = evaluate(ac, c.agent_config_block, baseline);
  const blocking = [...e1.blocking, ...e2.blocking];
  return { verdict: blocking.length ? "block" : "pass", blocking, recorded: [...e1.recorded, ...e2.recorded], known: [...e1.known, ...e2.known] };
}

// ---------------------------------------------------------------- k8s: ephemeral kind cluster (step 4)
function which(bin) {
  if (bin.includes("/")) return exists(bin) ? bin : null;
  for (const d of (process.env.PATH || "").split(path.delimiter)) if (d && exists(path.join(d, bin))) return path.join(d, bin);
  return null;
}
export function k8sInputs(root, c) {
  root = path.resolve(root);
  const bases = c.k8s_paths.length ? c.k8s_paths.map((p) => path.join(root, p)) : [root];
  const manifests = new Set(), charts = new Set(), compose = new Set();
  for (const base of bases) {
    if (!exists(base)) continue;
    for (const [rel] of walk(base)) {
      const f = basename(rel);
      const relr = path.relative(root, path.join(base, rel)).split(path.sep).join("/");
      if (relr.startsWith(".github/")) continue;
      if (f === "Chart.yaml") charts.add(path.posix.dirname(relr));
      else if (/^(docker-)?compose(\.[\w-]+)?\.ya?ml$/.test(f)) compose.add(relr);
      else if (f.endsWith(".yaml") || f.endsWith(".yml")) {
        const txt = fs.readFileSync(path.join(base, rel), "utf8");
        if (!txt.includes("{{") && /^apiVersion:/m.test(txt) && /^kind:/m.test(txt)) manifests.add(relr);
      }
    }
  }
  const man = [...manifests].filter((m) => ![...charts].some((ch) => m.startsWith(ch + "/"))).sort(cmpStr);
  return { manifests: man, charts: [...charts].sort(cmpStr), compose: c.k8s_paths.length ? [] : [...compose].sort(cmpStr) };
}
const isNamespace = (p) => /^kind:\s*Namespace\s*$/m.test(fs.readFileSync(p, "utf8"));

export function kindGate(root, c, run = defaultRun, guard = null, baseline = null) {
  guard = guard || (() => defaultGuard(c));
  root = path.resolve(root);
  const inp = k8sInputs(root, c);
  if (!inp.manifests.length && !inp.charts.length) return { state: "skipped", reason: "no k8s manifests", ...inp };
  const g = guard();
  if (!g.ok) return { state: "deferred", guard: g, ...inp };
  if (baseline === null) baseline = loadBaseline(path.join(root, c.baseline));
  const name = `sl-${crypto.randomBytes(4).toString("hex")}`;
  const ctx = `kind-${name}`;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "sl-k8s-"));
  const kc = path.join(work, "kubeconfig");
  const kb = [c.bins.kubectl, "--kubeconfig", kc, "--context", ctx];
  const res = { cluster: name, ...inp, applied: 0, apply_failed: [] };
  const apply = (target, label, recursive = false) => {
    const [rc, , err] = call(run, [...kb, "apply", ...(recursive ? ["-R"] : []), "-f", target], { timeout: 120 });
    if (rc === 0) res.applied += 1;
    else res.apply_failed.push({ file: label, error: mask(err.trim().slice(-200)) });
  };
  const scan = (tag) => {
    const rep = path.join(work, `trivy-k8s-${tag}.json`);
    const [rc, , err] = call(run, [c.bins.trivy, "k8s", ctx, "--kubeconfig", kc, "--quiet", "--report", "all", "--format", "json", "--output", rep,
      "--scanners", c.k8s_scanners.join(","), "--disable-node-collector"], { timeout: c.timeout * 20 });
    if (rc !== 0 || !exists(rep)) throw new ScanError(`trivy k8s (${tag}) rc=${rc}: ${mask(err.slice(-300))}`);
    return parseTrivy(readText(rep));
  };
  try {
    const [rc, , err] = call(run, [c.bins.kind, "create", "cluster", "--name", name, "--kubeconfig", kc, "--wait", "180s"], { timeout: 600 });
    if (rc !== 0) return { ...res, state: "error", error: `kind create rc=${rc}: ${mask(err.slice(-300))}` };
    const platform = new Set(scan("platform").map((f) => f.key));
    const ordered = [...inp.manifests].sort((a, b) => (isNamespace(path.join(root, a)) ? 0 : 1) - (isNamespace(path.join(root, b)) ? 0 : 1) || cmpStr(a, b));
    for (const m of ordered) apply(path.join(root, m), m);
    for (const ch of inp.charts) {
      const od = path.join(work, "chart-" + ch.replace(/\//g, "_"));
      const [hrc, , herr] = call(run, [c.bins.helm, "template", "shift-left", path.join(root, ch), "--output-dir", od], { timeout: 120 });
      if (hrc === 0) apply(od, ch, true);
      else res.apply_failed.push({ file: ch, error: mask(herr.trim().slice(-200)) });
    }
    if (inp.compose.length && !which(c.bins.kompose)) res.compose = "skipped: kompose not installed";
    else if (inp.compose.length) {
      for (const f of inp.compose) {
        const od = path.join(work, "compose-" + f.replace(/\//g, "_"));
        if (call(run, [c.bins.kompose, "convert", "-f", path.join(root, f), "-o", od + "/"], { timeout: 120 })[0] === 0) apply(od, f, true);
      }
      res.compose = "converted";
    }
    const fs_ = scan("repo").filter((f) => !platform.has(f.key));
    const ev = evaluate(fs_, c.k8s_block, baseline);
    return { ...res, state: ev.blocking.length ? "block" : res.apply_failed.length ? "incomplete" : "pass", platform_findings: platform.size,
      critical: sevCount(fs_, "CRITICAL"), high: sevCount(fs_, "HIGH"), new_blocking: ev.blocking.map((f) => f.key), findings: fs_ };
  } catch (e) {
    if (e instanceof ScanError) return { ...res, state: "error", error: String(e.message) };
    throw e;
  } finally {
    call(run, [c.bins.kind, "delete", "cluster", "--name", name, "--kubeconfig", kc], { timeout: 300 });
    fs.rmSync(work, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- CLI
function emit(obj, code) {
  console.log(mask(JSON.stringify(obj, null, 1)));
  return code;
}
export function verdictCode(v) {
  return v === "block" ? 1 : ["error", "incomplete"].includes(v) ? 2 : 0;
}

function parseArgs(argv) {
  const a = { cmd: argv[0], pos: [], trivy: [] };
  const rest = argv.slice(1);
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i];
    if (t === "--kind") a.kind = rest[++i];
    else if (t === "--root") a.root = rest[++i];
    else if (t === "--out") a.out = rest[++i];
    else if (t === "--note") a.note = rest[++i];
    else if (t === "--trivy") a.trivy.push(rest[++i]);
    else if (t.startsWith("--")) throw new ValueError(`unknown option ${t}`);
    else a.pos.push(t);
  }
  return a;
}
const readStdin = () => { try { return fs.readFileSync(0, "utf8"); } catch { return ""; } };

export function main(argv = process.argv.slice(2), run = defaultRun, env = null, guard = null) {
  let a;
  try { a = parseArgs(argv); } catch (e) { return emit({ verdict: "error", error: mask(String(e.message)) }, 2); }
  const cmds = ["config", "precheck", "lockscan", "images", "kind-gate", "secrets", "prepush", "trivy-eval", "image-scan", "zerosec", "baseline"];
  if (!cmds.includes(a.cmd)) { console.error(`usage: shiftleft.mjs {${cmds.join(",")}} ...`); return 2; }
  try {
    const c = loadConfig(env);
    if (a.cmd === "config") return emit(c, 0);
    if (a.cmd === "precheck") {
      if (a.pos.length < 3) throw new ValueError("usage: precheck <ecosystem> <name> <version>");
      const r = precheck(a.pos[0], a.pos[1], a.pos[2], c, run);
      return emit(r, verdictCode(r.verdict));
    }
    const root = a.cmd === "trivy-eval" ? (a.root ?? ".") : (a.pos[0] ?? ".");
    const base = loadBaseline(path.join(root, c.baseline));
    let r;
    if (a.cmd === "lockscan") r = evaluate(osvScan(root, findLockfiles(root), c, run), c.dep_block, base);
    else if (a.cmd === "secrets") {
      const g = gitleaksRange(root, a.pos[1], c, run);
      r = { ...g, verdict: g.leaks ? "block" : "pass" };
    } else if (a.cmd === "prepush") {
      r = prepush(root, readStdin(), c, run);
      if (r.verdict === "block") {
        const keys = r.deps.blocking.slice(0, 5).map((f) => f.key).join(", ");
        console.error("shift-left pre-push BLOCKED: " + r.reasons.join("; ") + (keys ? ` [${keys}]` : "")
          + ". Fix or upgrade; accepted debt goes in the baseline file via review, never by skipping the hook.");
      }
    } else if (a.cmd === "images") r = checkImages(root, base);
    else if (a.cmd === "trivy-eval") {
      if (!["image", "k8s"].includes(a.kind)) throw new ValueError("--kind must be image or k8s");
      r = evaluate(parseTrivy(readText(a.pos[0])), a.kind === "image" ? c.image_block : c.k8s_block, base);
    } else if (a.cmd === "image-scan") r = imageScan(root, c, base, a.out ?? "sbom", run);
    else if (a.cmd === "zerosec") r = zerosecDiff(root, a.pos[1], c, base, run);
    else if (a.cmd === "kind-gate") r = kindGate(root, c, run, guard, base);
    else {
      const fs_ = osvScan(root, findLockfiles(root), c, run);
      fs_.push(...checkImages(root, new Set()).unpinned_new.map((k) => ({ key: k, severity: "POLICY" })));
      for (const t of a.trivy) fs_.push(...parseTrivy(readText(t)));
      const n = writeBaseline(path.join(root, c.baseline), fs_, a.note ?? "");
      return emit({ baseline: path.join(root, c.baseline), entries: n }, 0);
    }
    return emit(r, verdictCode(r.verdict ?? r.state));
  } catch (e) {
    return emit({ verdict: "error", error: mask(String(e.message ?? e)) }, 2);
  }
}

// run the CLI only when executed directly (import.meta.main), never when imported by tests
// portable across Node 20/22/24 (import.meta.main needs Node >= 24): main only when this file is the entry script
const evaluated = process.execArgv.some((a) => a === "-e" || a === "--eval" || a === "-p" || a === "--print" || a.startsWith("--eval="));
const entry = !evaluated && process.argv[1] ? pathToFileURL(fs.realpathSync(process.argv[1])).href : "";
if (entry === import.meta.url) process.exit(main());
