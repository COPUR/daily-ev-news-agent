import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import { buildLocalRuntimeEnv } from "../scripts/local-runtime-env.mjs";

describe("secure local runtime startup", () => {
  it("generates a process-only JWT signing key for development", () => {
    const createSecret = vi.fn(() => "x".repeat(64));

    const runtime = buildLocalRuntimeEnv({ NODE_ENV: "development" }, createSecret);

    expect(runtime.INTERNAL_AUTH_JWT_SECRET).toBe("x".repeat(64));
    expect(runtime.INTERNAL_AUTH_TOKEN_TTL_SECONDS).toBe("10800");
    expect(createSecret).toHaveBeenCalledOnce();
  });

  it("preserves an explicitly injected operator session TTL", () => {
    const runtime = buildLocalRuntimeEnv({
      NODE_ENV: "development",
      INTERNAL_AUTH_TOKEN_TTL_SECONDS: "3600",
    }, () => "x".repeat(64));

    expect(runtime.INTERNAL_AUTH_TOKEN_TTL_SECONDS).toBe("3600");
  });

  it("supplies non-secret local worker and Ollama defaults without overriding explicit values", () => {
    const defaults = buildLocalRuntimeEnv({
      NODE_ENV: "development",
      LLM_PROVIDER: "ollama",
      LOCAL_LLM_ENDPOINT: "http://127.0.0.1:11434/api/generate",
    }, () => "x".repeat(64));

    expect(defaults.NEWS_SOURCE_WORKER_ENABLED).toBe("true");
    expect(defaults.OLLAMA_BASE_URL).toBe("http://127.0.0.1:11434");

    const explicit = buildLocalRuntimeEnv({
      NODE_ENV: "development",
      LLM_PROVIDER: "ollama",
      NEWS_SOURCE_WORKER_ENABLED: "false",
      OLLAMA_BASE_URL: "http://ollama.internal:11434",
    }, () => "x".repeat(64));

    expect(explicit.NEWS_SOURCE_WORKER_ENABLED).toBe("false");
    expect(explicit.OLLAMA_BASE_URL).toBe("http://ollama.internal:11434");
  });

  it("preserves an injected secret and never generates one for production", () => {
    const createSecret = vi.fn(() => "generated-secret");
    const injected = "managed-secret".repeat(4);

    expect(buildLocalRuntimeEnv({ NODE_ENV: "development", INTERNAL_AUTH_JWT_SECRET: injected }, createSecret)
      .INTERNAL_AUTH_JWT_SECRET).toBe(injected);
    expect(buildLocalRuntimeEnv({ NODE_ENV: "production" }, createSecret).INTERNAL_AUTH_JWT_SECRET).toBeUndefined();
    expect(createSecret).not.toHaveBeenCalled();
  });

  it("routes npm start through the non-persistent local launcher", () => {
    const packageJson = JSON.parse(readFileSync(path.resolve("package.json"), "utf8"));
    const launcher = readFileSync(path.resolve("scripts/start-local.mjs"), "utf8");
    const bootstrap = readFileSync(path.resolve("scripts/boot-local.mjs"), "utf8");

    expect(packageJson.scripts.start).toBe("node scripts/start-local.mjs");
    expect(launcher).toContain("buildLocalRuntimeEnv(process.env)");
    expect(launcher).toContain("injectLocalRuntimeSecretMasterKey");
    expect(bootstrap).toContain("injectLocalRuntimeSecretMasterKey");
    expect(launcher).not.toMatch(/writeFile|appendFile|copyFile|createWriteStream/);
    expect(launcher).not.toContain('".env"');
  });
});
