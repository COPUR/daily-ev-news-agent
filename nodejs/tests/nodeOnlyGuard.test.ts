import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scanForPythonArtifacts } from "../src/utils/nodeOnlyGuard.js";

const tempDirs: string[] = [];

function mkTmpDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "node-only-guard-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("node-only guard", () => {
  it("detects python file and directory artifacts", () => {
    const root = mkTmpDir();
    fs.mkdirSync(path.join(root, "__pycache__"), { recursive: true });
    fs.mkdirSync(path.join(root, ".venv"), { recursive: true });
    fs.writeFileSync(path.join(root, "tool.py"), "print('x')\n", "utf-8");
    fs.writeFileSync(path.join(root, "cache.pyc"), "x", "utf-8");

    const artifacts = scanForPythonArtifacts(root).map((item) => `${item.kind}:${item.path}`);
    expect(artifacts.some((item) => item.endsWith("file:tool.py"))).toBe(true);
    expect(artifacts.some((item) => item.endsWith("file:cache.pyc"))).toBe(true);
    expect(artifacts.some((item) => item.endsWith("directory:__pycache__"))).toBe(true);
    expect(artifacts.some((item) => item.endsWith("directory:.venv"))).toBe(true);
  });

  it("ignores typical dependency/build folders", () => {
    const root = mkTmpDir();
    fs.mkdirSync(path.join(root, "node_modules"), { recursive: true });
    fs.mkdirSync(path.join(root, ".git"), { recursive: true });
    fs.mkdirSync(path.join(root, "dist"), { recursive: true });
    fs.mkdirSync(path.join(root, ".runtime"), { recursive: true });
    fs.writeFileSync(path.join(root, "node_modules", "ignored.py"), "print('x')\n", "utf-8");
    fs.writeFileSync(path.join(root, ".git", "ignored.py"), "print('x')\n", "utf-8");
    fs.writeFileSync(path.join(root, "dist", "ignored.py"), "print('x')\n", "utf-8");
    fs.writeFileSync(path.join(root, ".runtime", "ignored.py"), "print('x')\n", "utf-8");

    expect(scanForPythonArtifacts(root)).toEqual([]);
  });

  it("reports no python artifacts in repository", () => {
    const repoRoot = path.resolve(process.cwd(), "..");
    const artifacts = scanForPythonArtifacts(repoRoot);
    expect(artifacts).toEqual([]);
  });

  it("returns empty list for a missing directory", () => {
    const missing = path.join(mkTmpDir(), "does-not-exist");
    expect(scanForPythonArtifacts(missing)).toEqual([]);
  });

  it("ignores symbolic links", () => {
    const root = mkTmpDir();
    const target = path.join(root, "target.py");
    const link = path.join(root, "linked.py");
    fs.writeFileSync(target, "print('x')\n", "utf-8");
    fs.symlinkSync(target, link);

    const artifacts = scanForPythonArtifacts(root).map((item) => item.path);
    expect(artifacts).toContain("target.py");
    expect(artifacts).not.toContain("linked.py");
  });
});
