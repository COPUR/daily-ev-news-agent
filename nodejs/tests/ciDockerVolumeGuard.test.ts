import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  findLeakedAnonymousVolumes,
  inspectContainerVolumes,
  isAnonymousVolumeName,
  parseAnonymousVolumeIds,
  runCli,
  runDockerCommand,
  snapshotDanglingAnonymousVolumes,
  verifyJobAnonymousVolumes,
  verifyNoLeakedVolumes,
} from "../scripts/ci-docker-volume-guard.mjs";

const VOL_A = "a".repeat(64);
const VOL_B = "b".repeat(64);
const VOL_C = "c".repeat(64);

describe("CI Docker anonymous volume guard", () => {
  it("recognizes 64-hex anonymous Docker volume IDs and ignores named volumes", () => {
    expect(isAnonymousVolumeName(VOL_A)).toBe(true);
    expect(isAnonymousVolumeName("mongodb-ha-1-data")).toBe(false);
    expect(isAnonymousVolumeName("not-hex-64")).toBe(false);

    const parsed = parseAnonymousVolumeIds(`${VOL_A}\nmongodb-ha-1-data\n${VOL_B}\n${VOL_A}\n`);
    expect(parsed).toEqual([VOL_A, VOL_B]);
  });

  it("reports zero growth when no new dangling anonymous volumes remain", () => {
    const result = findLeakedAnonymousVolumes([VOL_A], [VOL_A]);
    expect(result.leaked).toEqual([]);
    expect(result.beforeCount).toBe(1);
    expect(result.afterCount).toBe(1);
  });

  it("detects leaked anonymous volumes created during the CI job", () => {
    const result = findLeakedAnonymousVolumes([VOL_A], [VOL_A, VOL_B, VOL_C]);
    expect(result.leaked).toEqual([VOL_B, VOL_C]);
    expect(result.beforeCount).toBe(1);
    expect(result.afterCount).toBe(3);
  });

  it("fails verification when anonymous volume growth or leftover run containers retain volumes", () => {
    const res = verifyNoLeakedVolumes({
      beforeAnonymousIds: [VOL_A],
      afterDanglingIds: [VOL_A, VOL_B],
      remainingContainers: ["mongodb-ci-123-1"],
      remainingContainerVolumes: [VOL_C],
    });
    expect(res.ok).toBe(false);
    expect(res.leakedDanglingVolumes).toEqual([VOL_B]);
    expect(res.remainingContainers).toEqual(["mongodb-ci-123-1"]);
    expect(res.remainingContainerVolumes).toEqual([VOL_C]);
    expect(res.summary).toContain("leaked_dangling=1");

    const okRes = verifyNoLeakedVolumes({
      beforeAnonymousIds: [VOL_A],
      afterDanglingIds: [VOL_A],
      remainingContainers: [],
      remainingContainerVolumes: [],
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.summary).toContain("leaked_dangling=0");
  });

  it("snapshots dangling volumes to file and detects leaked container/dangling volumes via docker runner", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vol-guard-test-"));
    const snapshotPath = path.join(tmpDir, "before.txt");
    try {
      let phase: "before" | "clean" | "leaked" = "before";
      const execDocker = (args: string[]) => {
        const key = args.join(" ");
        if (key === "volume ls -q --filter dangling=true") {
          if (phase === "before") return { ok: true, stdout: `${VOL_A}\nnamed-vol\n` };
          if (phase === "clean") return { ok: true, stdout: `${VOL_A}\nnamed-vol\n` };
          return { ok: true, stdout: `${VOL_A}\n${VOL_B}\n` };
        }
        if (args[0] === "ps" && args[1] === "-a") {
          return {
            ok: true,
            stdout: phase === "leaked" ? "mongodb-ci-99-1" : "",
          };
        }
        if (args[0] === "inspect") {
          return {
            ok: phase === "leaked",
            stdout: phase === "leaked" ? `${VOL_C}\n` : "",
          };
        }
        return { ok: true, stdout: "" };
      };

      const snapped = snapshotDanglingAnonymousVolumes(snapshotPath, execDocker);
      expect(snapped).toEqual([VOL_A]);

      const inspectedEmpty = inspectContainerVolumes([], execDocker);
      expect(inspectedEmpty).toEqual([]);

      phase = "clean";
      const cleanReport = verifyJobAnonymousVolumes({
        beforePath: snapshotPath,
        containerNames: ["mongodb-ci-99-1"],
        execDocker,
      });
      expect(cleanReport.ok).toBe(true);

      phase = "leaked";
      const leakedReport = verifyJobAnonymousVolumes({
        beforePath: snapshotPath,
        containerNames: ["mongodb-ci-99-1"],
        execDocker,
      });
      expect(leakedReport.ok).toBe(false);
      expect(leakedReport.leakedDanglingVolumes).toEqual([VOL_B]);
      expect(leakedReport.remainingContainers).toEqual(["mongodb-ci-99-1"]);
      expect(leakedReport.remainingContainerVolumes).toEqual([VOL_C]);

      const logs: string[] = [];
      const errors: string[] = [];
      phase = "before";
      expect(
        runCli(["snapshot", snapshotPath], {
          execDocker,
          log: (msg: string) => logs.push(msg),
          error: (msg: string) => errors.push(msg),
        }),
      ).toBe(0);
      phase = "clean";
      expect(
        runCli(["verify", "--before", snapshotPath, "--containers", "mongodb-ci-99-1"], {
          execDocker,
          log: (msg: string) => logs.push(msg),
          error: (msg: string) => errors.push(msg),
        }),
      ).toBe(0);
      phase = "leaked";
      expect(
        runCli(["verify", "--before", snapshotPath, "--containers", "mongodb-ci-99-1"], {
          execDocker,
          log: (msg: string) => logs.push(msg),
          error: (msg: string) => errors.push(msg),
        }),
      ).toBe(1);
      expect(errors.some((e) => e.includes("LEAKED anonymous volumes"))).toBe(true);
      expect(errors.some((e) => e.includes("REMAINING containers"))).toBe(true);
      expect(errors.some((e) => e.includes("REMAINING container volumes"))).toBe(true);
      expect(
        runCli(["unknown"], {
          log: (msg: string) => logs.push(msg),
          error: (msg: string) => errors.push(msg),
        }),
      ).toBe(2);

      const spawnRes = runDockerCommand(["--version"], () => ({
        status: 0,
        stdout: "Docker version 27.0.0\n",
        stderr: "",
      }));
      expect(spawnRes).toEqual({ ok: true, stdout: "Docker version 27.0.0\n", stderr: "" });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
