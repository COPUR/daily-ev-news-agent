#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const ANONYMOUS_VOLUME_RE = /^[0-9a-f]{64}$/i;

export function isAnonymousVolumeName(name) {
  return ANONYMOUS_VOLUME_RE.test(String(name ?? "").trim());
}

export function parseAnonymousVolumeIds(stdout) {
  const seen = new Set();
  for (const line of String(stdout ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (isAnonymousVolumeName(trimmed)) {
      seen.add(trimmed);
    }
  }
  return [...seen];
}

export function findLeakedAnonymousVolumes(beforeIds, afterIds) {
  const before = new Set(beforeIds.map((id) => String(id).trim()).filter(isAnonymousVolumeName));
  const after = [...new Set(afterIds.map((id) => String(id).trim()).filter(isAnonymousVolumeName))];
  const leaked = after.filter((id) => !before.has(id));
  return {
    beforeCount: before.size,
    afterCount: after.length,
    leaked,
  };
}

export function runDockerCommand(args, spawnImpl = spawnSync) {
  const res = spawnImpl("docker", args, {
    encoding: "utf8",
    shell: false,
  });
  return {
    ok: res.status === 0,
    stdout: String(res.stdout ?? ""),
    stderr: String(res.stderr ?? ""),
  };
}

export function inspectContainerVolumes(containerNames, execDocker = runDockerCommand) {
  const names = containerNames.map((n) => String(n ?? "").trim()).filter(Boolean);
  if (names.length === 0) return [];
  const volumes = new Set();
  for (const name of names) {
    const inspected = execDocker([
      "inspect",
      "-f",
      '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}}\n{{end}}{{end}}',
      name,
    ]);
    if (!inspected.ok) continue;
    for (const id of parseAnonymousVolumeIds(inspected.stdout)) {
      volumes.add(id);
    }
  }
  return [...volumes];
}

export function snapshotDanglingAnonymousVolumes(outputPath, execDocker = runDockerCommand) {
  const listResult = execDocker(["volume", "ls", "-q", "--filter", "dangling=true"]);
  if (!listResult.ok) {
    throw new Error(`Failed to list dangling Docker volumes: ${listResult.stderr || listResult.stdout}`);
  }
  const ids = parseAnonymousVolumeIds(listResult.stdout);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, ids.length > 0 ? `${ids.join("\n")}\n` : "", "utf8");
  return ids;
}

export function verifyNoLeakedVolumes(input) {
  const growth = findLeakedAnonymousVolumes(input.beforeAnonymousIds, input.afterDanglingIds);
  const remainingContainers = [...new Set(input.remainingContainers.map((c) => c.trim()).filter(Boolean))];
  const remainingContainerVolumes = [
    ...new Set(input.remainingContainerVolumes.map((v) => v.trim()).filter(Boolean)),
  ];
  const ok =
    growth.leaked.length === 0
    && remainingContainers.length === 0
    && remainingContainerVolumes.length === 0;
  const summary = [
    `before_dangling=${growth.beforeCount}`,
    `after_dangling=${growth.afterCount}`,
    `leaked_dangling=${growth.leaked.length}`,
    `remaining_containers=${remainingContainers.length}`,
    `remaining_container_volumes=${remainingContainerVolumes.length}`,
  ].join(" ");
  return {
    ok,
    beforeCount: growth.beforeCount,
    afterCount: growth.afterCount,
    leakedDanglingVolumes: growth.leaked,
    remainingContainers,
    remainingContainerVolumes,
    summary,
  };
}

export function verifyJobAnonymousVolumes(options) {
  const execDocker = options.execDocker ?? runDockerCommand;
  const beforeRaw = fs.existsSync(options.beforePath)
    ? fs.readFileSync(options.beforePath, "utf8")
    : "";
  const beforeAnonymousIds = parseAnonymousVolumeIds(beforeRaw);

  const afterResult = execDocker(["volume", "ls", "-q", "--filter", "dangling=true"]);
  if (!afterResult.ok) {
    throw new Error(`Failed to list dangling Docker volumes: ${afterResult.stderr || afterResult.stdout}`);
  }
  const afterDanglingIds = parseAnonymousVolumeIds(afterResult.stdout);

  const candidateNames = (options.containerNames ?? []).map((n) => n.trim()).filter(Boolean);
  const remainingContainers = [];
  for (const name of candidateNames) {
    const ps = execDocker(["ps", "-a", "--filter", `name=^/${name}$`, "--format", "{{.Names}}"]);
    if (ps.ok) {
      for (const line of String(ps.stdout ?? "").split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) remainingContainers.push(trimmed);
      }
    }
  }
  const remainingContainerVolumes = inspectContainerVolumes(remainingContainers, execDocker);

  return verifyNoLeakedVolumes({
    beforeAnonymousIds,
    afterDanglingIds,
    remainingContainers,
    remainingContainerVolumes,
  });
}

function parseCliArgs(argv) {
  const [command, ...rest] = argv;
  const flags = { beforePath: "", containers: [], snapshotPath: "" };
  if (command === "snapshot") {
    flags.snapshotPath = rest[0] ?? "";
    return { command, ...flags };
  }
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i] === "--before" && rest[i + 1]) {
      flags.beforePath = rest[i + 1];
      i += 1;
    } else if (rest[i] === "--containers" && rest[i + 1]) {
      flags.containers.push(...rest[i + 1].split(",").map((v) => v.trim()).filter(Boolean));
      i += 1;
    }
  }
  return { command, ...flags };
}

export function runCli(argv, deps = {}) {
  const execDocker = deps.execDocker ?? runDockerCommand;
  const log = deps.log ?? console.log;
  const error = deps.error ?? console.error;
  const parsed = parseCliArgs(argv);

  if (parsed.command === "snapshot" && parsed.snapshotPath) {
    const ids = snapshotDanglingAnonymousVolumes(parsed.snapshotPath, execDocker);
    log(`[ci-docker-volume-guard] snapshot before_dangling=${ids.length} file=${parsed.snapshotPath}`);
    return 0;
  }

  if (parsed.command === "verify" && parsed.beforePath) {
    const report = verifyJobAnonymousVolumes({
      beforePath: parsed.beforePath,
      containerNames: parsed.containers,
      execDocker,
    });
    log(`[ci-docker-volume-guard] ${report.summary}`);
    if (!report.ok) {
      if (report.leakedDanglingVolumes.length > 0) {
        error(`[ci-docker-volume-guard] LEAKED anonymous volumes: ${report.leakedDanglingVolumes.join(", ")}`);
      }
      if (report.remainingContainers.length > 0) {
        error(`[ci-docker-volume-guard] REMAINING containers: ${report.remainingContainers.join(", ")}`);
      }
      if (report.remainingContainerVolumes.length > 0) {
        error(
          `[ci-docker-volume-guard] REMAINING container volumes: ${report.remainingContainerVolumes.join(", ")}`,
        );
      }
      return 1;
    }
    return 0;
  }

  error(
    "Usage:\n  ci-docker-volume-guard.mjs snapshot <path>\n  ci-docker-volume-guard.mjs verify --before <path> [--containers c1,c2]",
  );
  return 2;
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  process.exitCode = runCli(process.argv.slice(2));
}
