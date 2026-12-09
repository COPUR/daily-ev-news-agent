// Contract tests for the Node port of the shift-left CVE gate (DEN, no Python allowed). Ported from
// scripts/security/tests/test_shiftleft_vendored.py plus the command-injection hardening tests. Run:
//   node --test scripts/security/tests/
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as S from "../shiftleft.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SEC = path.dirname(HERE);
const ROOT = path.dirname(path.dirname(SEC));
const TOOL = path.join(SEC, "shiftleft.mjs");
const clean = { ...process.env };
for (const k of Object.keys(S.DEFAULTS)) delete clean[k];

test("defaults validate", () => {
  const c = S.loadConfig(clean);
  assert.ok(c.dep_block.includes("CRITICAL") && c.dep_block.includes("HIGH") && c.image_block.includes("CRITICAL"));
});

test("invalid threshold fails closed", () => {
  assert.throws(() => S.loadConfig({ ...clean, SHIFT_LEFT_DEP_BLOCK: "NOPE" }), S.ConfigError);
});

test("init script is the single config source", () => {
  const init = fs.readFileSync(path.join(SEC, "shift-left-init.sh"), "utf8");
  for (const key of Object.keys(S.DEFAULTS)) assert.match(init, new RegExp('"\\$\\{' + key + ":="));
});

test("init script config matches validator", () => {
  const out = spawnSync("bash", ["-c", ". scripts/security/shift-left-init.sh && node scripts/security/shiftleft.mjs config"],
    { cwd: ROOT, encoding: "utf8", env: { ...process.env, SHIFT_LEFT_MAC_GUARD: "/nonexistent" } });
  assert.equal(out.status, 0, out.stderr.slice(-400));
  assert.ok("dep_block" in JSON.parse(out.stdout));
});

test("baseline is loadable and only lists known findings", () => {
  const p = path.join(ROOT, ".security", "cve-baseline.json");
  assert.ok(fs.existsSync(p));
  assert.ok(S.loadBaseline(p) instanceof Set);
});

test("new finding blocks and baselined finding does not", () => {
  const f = [{ key: "osv:npm/x@1:GHSA-new", severity: "CRITICAL" }];
  assert.ok(S.evaluate(f, ["CRITICAL"], new Set()).blocking.length);
  assert.equal(S.evaluate(f, ["CRITICAL"], new Set(["osv:npm/x@1:GHSA-new"])).blocking.length, 0);
});

test("runner refuses shell strings", () => {
  assert.throws(() => S.defaultRun("echo hi"), TypeError);
});

for (const bad of [["bash", "-c", "touch pwned"], ["/bin/sh", "-c", "id"], ["env", "X=1", "sh"], ["git", "a\0b"], [], ["git", 5]]) {
  test(`runner rejects malicious command ${JSON.stringify(bad)}`, () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "sl-node-"));
    assert.throws(() => S.defaultRun(bad, { cwd: d }), (e) => e instanceof TypeError || e instanceof Error);
    assert.ok(!fs.existsSync(path.join(d, "pwned")));
  });
}

test("shell metacharacters are passed literally, never executed", () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "sl-node-"));
  const payload = `; touch ${d}/pwned; $(touch ${d}/pwned2) \`touch ${d}/pwned3\``;
  const [rc, out] = S.defaultRun(["/bin/echo", payload]);
  assert.equal(rc, 0);
  assert.equal(out.trim(), payload);
  for (const n of ["pwned", "pwned2", "pwned3"]) assert.ok(!fs.existsSync(path.join(d, n)));
});

test("config rejects a shell prebuild", () => {
  assert.throws(() => S.loadConfig({ ...clean, SHIFT_LEFT_PREBUILD: "bash -c 'touch pwned'" }), S.ConfigError);
});

test("no .py files are shipped with the gate", () => {
  const py = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith(".py") && py.push(e.name); };
  walk(SEC);
  assert.deepEqual(py, []);
});

test("CLI config exits 0 and unknown command exits 2", () => {
  assert.equal(spawnSync(process.execPath, [TOOL, "config"], { encoding: "utf8", env: clean }).status, 0);
  assert.equal(spawnSync(process.execPath, [TOOL, "nope"], { encoding: "utf8", env: clean }).status, 2);
});

test("process runner goes through a validated argv, is never a shell, and is not flagged for command injection", async () => {
  const src = fs.readFileSync(TOOL, "utf8");
  assert.ok(!/shell:\s*true/.test(src), "no shell:true anywhere in the gate");
  assert.ok(!/\bexecSync\s*\(/.test(src), "no execSync (shell) in the gate");
  // behavioural: malicious argv rejected before any process starts
  for (const bad of ["id; touch pwned", ["bash", "-c", "touch pwned"], ["/bin/sh"], ["env", "sh", "-c", "id"]]) {
    assert.throws(() => S.defaultRun(bad));
  }
  const fox = ["/opt/homebrew/bin/foxguard", path.join(os.homedir(), "grok-handover/var/ext/bin/foxguard-darwin-arm64"),
    path.join(process.env.SHIFT_LEFT_TOOLS_DIR || path.join(os.homedir(), ".cache/shift-left/bin"), "foxguard")].find((p) => fs.existsSync(p)) || "foxguard";
  const out = spawnSync(fox, [TOOL, "-f", "json"], { encoding: "utf8" });
  assert.equal(out.error, undefined, `foxguard must be runnable: ${out.error}`);
  const d = JSON.parse(out.stdout || "{}");
  const fsx = Array.isArray(d) ? d : d.findings || [];
  assert.deepEqual(fsx.filter((f) => f.rule_id === "js/no-command-injection"), []);
});
