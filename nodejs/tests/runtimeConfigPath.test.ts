import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveRuntimeConfigFilePath } from "../src/config/runtimeConfigPath.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("runtime configuration file path", () => {
  const workingDirectory = "/srv/daily-ev-news";

  it("keeps the local default at the working-directory .env file", () => {
    expect(resolveRuntimeConfigFilePath(undefined, workingDirectory))
      .toBe(path.resolve(workingDirectory, ".env"));
    expect(resolveRuntimeConfigFilePath("", workingDirectory))
      .toBe(path.resolve(workingDirectory, ".env"));
  });

  it("supports an explicit writable absolute deployment path", () => {
    expect(resolveRuntimeConfigFilePath("/app/runtime-config/.env", workingDirectory))
      .toBe("/app/runtime-config/.env");
  });

  it("resolves an explicit relative path from the working directory", () => {
    expect(resolveRuntimeConfigFilePath("var/runtime.env", workingDirectory))
      .toBe(path.resolve(workingDirectory, "var/runtime.env"));
  });

  it("rejects null bytes", () => {
    expect(() => resolveRuntimeConfigFilePath("runtime\u0000.env", workingDirectory))
      .toThrow(/null byte/i);
  });

  it("persists runtime-admin updates to the configured writable file", async () => {
    const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "daily-ev-runtime-config-"));
    const configuredFile = path.join(tempDirectory, ".env");
    vi.stubEnv("SKIP_DOTENV_LOAD", "true");
    vi.stubEnv("RUNTIME_CONFIG_FILE", configuredFile);
    vi.stubEnv("LOG_LEVEL", "info");
    vi.resetModules();

    try {
      const { updateConfig } = await import("../src/services/runtimeAdmin.js");
      expect(updateConfig("LOG_LEVEL", "debug")).toMatchObject({
        key: "LOG_LEVEL",
        value: "debug",
      });
      expect(fs.readFileSync(configuredFile, "utf8")).toBe("LOG_LEVEL=debug\n");
    } finally {
      fs.rmSync(tempDirectory, { recursive: true, force: true });
    }
  });
});
