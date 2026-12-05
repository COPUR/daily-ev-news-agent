import fs from "node:fs";
import path from "node:path";

export type PythonArtifact = {
  kind: "file" | "directory";
  path: string;
};

const IGNORED_DIRECTORIES = new Set([
  ".git",
  "node_modules",
  "dist",
  "coverage",
  ".npm-cache",
  ".runtime",
]);

const PYTHON_DIRECTORY_NAMES = new Set([
  "__pycache__",
  ".venv",
  ".pytest_cache",
]);

const ALLOWED_VERIFICATION_PYTHON_SCRIPTS = new Set([
  "deploy/local-deliverable/smoke_den_mvp.py",
  "nodejs/tests/features/tools/analyze.py",
  "nodejs/tests/features/tools/score.py",
]);

function toPosixPath(value: string): string {
  return value.split(path.sep).join("/");
}

function walk(rootDir: string, relativeDir: string, artifacts: PythonArtifact[]) {
  const currentDir = relativeDir ? path.join(rootDir, relativeDir) : rootDir;
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });

  for (const entry of entries) {
    const relPath = relativeDir ? path.join(relativeDir, entry.name) : entry.name;
    const relPosix = toPosixPath(relPath);

    if (entry.isDirectory()) {
      if (IGNORED_DIRECTORIES.has(entry.name)) {
        continue;
      }
      if (PYTHON_DIRECTORY_NAMES.has(entry.name)) {
        artifacts.push({ kind: "directory", path: relPosix });
        continue;
      }
      walk(rootDir, relPath, artifacts);
      continue;
    }

    if (entry.isSymbolicLink()) {
      continue;
    }

    if (
      entry.isFile()
      && (entry.name.endsWith(".py") || entry.name.endsWith(".pyc"))
      && !ALLOWED_VERIFICATION_PYTHON_SCRIPTS.has(relPosix)
    ) {
      artifacts.push({ kind: "file", path: relPosix });
    }
  }
}

export function scanForPythonArtifacts(rootDir: string): PythonArtifact[] {
  const absoluteRoot = path.resolve(rootDir);
  const artifacts: PythonArtifact[] = [];

  if (!fs.existsSync(absoluteRoot)) {
    return artifacts;
  }

  walk(absoluteRoot, "", artifacts);
  artifacts.sort((a, b) => `${a.kind}:${a.path}`.localeCompare(`${b.kind}:${b.path}`));
  return artifacts;
}
