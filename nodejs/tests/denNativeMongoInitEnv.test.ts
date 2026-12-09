import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(__dirname, "../..");
const initEnv = path.join(repoRoot, "deploy/native-mongo/init-env.sh");
const fakeHome = path.join(os.tmpdir(), "den-mongo-fake-home");
const keys = ["DEN_MONGO_PROFILE", "DEN_MONGO_HOST", "DEN_MONGO_PORT", "DEN_MONGO_USER", "DEN_MONGO_BIND_IP", "DEN_MONGO_HOME", "DEN_MONGO_CA", "DEN_MONGO_PW"];

function load(env: Record<string, string>) {
  const script = `set -euo pipefail; source "${initEnv}"; for k in ${keys.join(" ")}; do printf '%s=%s\\n' "$k" "\${!k-<unset>}"; done`;
  const result = spawnSync("bash", ["-c", script], { env: { PATH: process.env.PATH ?? "", HOME: fakeHome, ...env }, encoding: "utf8" });
  const vars = Object.fromEntries(
    result.stdout.split("\n").filter(Boolean).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );
  return { status: result.status, stderr: result.stderr, vars };
}

describe("deploy/native-mongo/init-env.sh (single config loader for native Mongo, ADR-0030)", () => {
  it("fails when the required DEN_MONGO_PROFILE is missing", () => {
    const r = load({});
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/DEN_MONGO_PROFILE is required \(host\|container\)/);
  });

  it("host profile: dev-only loopback defaults, bind follows host", () => {
    const r = load({ DEN_MONGO_PROFILE: "host" });
    expect(r.status).toBe(0);
    expect(r.vars).toMatchObject({
      DEN_MONGO_HOST: "127.0.0.1",
      DEN_MONGO_PORT: "27017",
      DEN_MONGO_USER: "den_app",
      DEN_MONGO_BIND_IP: "127.0.0.1",
      DEN_MONGO_HOME: `${fakeHome}/.den-mongo`,
      DEN_MONGO_CA: `${fakeHome}/.den-mongo/ca/ca.pem`,
    });
  });

  it("container profile reaches the host mongod through host.docker.internal", () => {
    const r = load({ DEN_MONGO_PROFILE: "container" });
    expect(r.status).toBe(0);
    expect(r.vars.DEN_MONGO_HOST).toBe("host.docker.internal");
  });

  it("env overrides win and are validated", () => {
    const ok = load({ DEN_MONGO_PROFILE: "host", DEN_MONGO_HOST: "10.0.0.5", DEN_MONGO_PORT: "27018", DEN_MONGO_USER: "den_ci", DEN_MONGO_BIND_IP: "0.0.0.0", DEN_MONGO_HOME: "/srv/mongo" });
    expect(ok.vars).toMatchObject({ DEN_MONGO_HOST: "10.0.0.5", DEN_MONGO_PORT: "27018", DEN_MONGO_USER: "den_ci", DEN_MONGO_BIND_IP: "0.0.0.0", DEN_MONGO_CA: "/srv/mongo/ca/ca.pem" });
    for (const [key, bad] of [["DEN_MONGO_PORT", "70000"], ["DEN_MONGO_PORT", "abc"], ["DEN_MONGO_USER", "bad user;"], ["DEN_MONGO_PROFILE", "prod"]]) {
      const r = load({ DEN_MONGO_PROFILE: "host", [key]: bad });
      expect(r.status, `${key}=${bad}`).not.toBe(0);
      expect(r.stderr).toMatch(new RegExp(key));
    }
  });

  it("never defines a secret value (passwords stay in the macOS keychain)", () => {
    expect(load({ DEN_MONGO_PROFILE: "host" }).vars.DEN_MONGO_PW).toBe("<unset>");
  });

  it("setup.sh, migrate.sh and make-env.sh load it instead of carrying their own defaults", () => {
    for (const rel of ["deploy/native-mongo/setup.sh", "deploy/native-mongo/migrate.sh", "deploy/local-deliverable/make-env.sh"]) {
      const text = fs.readFileSync(path.join(repoRoot, rel), "utf8");
      expect(text, rel).toMatch(/init-env\.sh/);
      expect(text, rel).not.toMatch(/DEN_MONGO_(HOST|PORT|USER|BIND_IP|HOME)(:-|=")\$?\{?[^}]*/);
    }
  });
});
