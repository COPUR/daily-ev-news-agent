import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
  LOCAL_RUNTIME_SECRET_KEYCHAIN_SERVICE,
  injectLocalRuntimeSecretMasterKey,
} from "../scripts/macos-keychain-runtime-secret.mjs";

describe("macOS Keychain local runtime secret injection", () => {
  it("preserves an explicitly injected key without touching Keychain", () => {
    const execute = vi.fn();
    const env = injectLocalRuntimeSecretMasterKey(
      { NODE_ENV: "development", RUNTIME_SECRETS_MASTER_KEY: "managed-key" },
      { platform: "darwin", account: "operator", execute },
    );

    expect(env.RUNTIME_SECRETS_MASTER_KEY).toBe("managed-key");
    expect(execute).not.toHaveBeenCalled();
  });

  it("does not create a local key in production", () => {
    const execute = vi.fn();
    const env = injectLocalRuntimeSecretMasterKey(
      { NODE_ENV: "production" },
      { platform: "darwin", account: "operator", execute },
    );

    expect(env.RUNTIME_SECRETS_MASTER_KEY).toBeUndefined();
    expect(execute).not.toHaveBeenCalled();
  });

  it("does not create a filesystem fallback on non-macOS hosts", () => {
    const execute = vi.fn();
    const env = injectLocalRuntimeSecretMasterKey(
      { NODE_ENV: "development" },
      { platform: "linux", account: "operator", execute },
    );

    expect(env.RUNTIME_SECRETS_MASTER_KEY).toBeUndefined();
    expect(execute).not.toHaveBeenCalled();
  });

  it("loads an existing key from the operator Keychain", () => {
    const execute = vi.fn(() => ({ status: 0, stdout: "keychain-key\n", stderr: "" }));
    const env = injectLocalRuntimeSecretMasterKey(
      { NODE_ENV: "development" },
      { platform: "darwin", account: "operator", execute },
    );

    expect(env.RUNTIME_SECRETS_MASTER_KEY).toBe("keychain-key");
    expect(execute).toHaveBeenCalledWith(
      "/usr/bin/security",
      ["find-generic-password", "-a", "operator", "-s", LOCAL_RUNTIME_SECRET_KEYCHAIN_SERVICE, "-w"],
      expect.objectContaining({ encoding: "utf8" }),
    );
  });

  it("creates a missing key through stdin without exposing it in argv", () => {
    const generated = "generated-runtime-master-key";
    const execute = vi.fn()
      .mockReturnValueOnce({ status: 44, stdout: "", stderr: "item not found" })
      .mockReturnValueOnce({ status: 0, stdout: "", stderr: "" })
      .mockReturnValueOnce({ status: 0, stdout: "", stderr: "" });
    const createTempDirectory = vi.fn(() => "/private/tmp/daily-ev-keychain-test");
    const removeTempDirectory = vi.fn();

    const env = injectLocalRuntimeSecretMasterKey(
      { NODE_ENV: "development" },
      {
        platform: "darwin",
        account: "operator",
        execute,
        createSecret: () => generated,
        createTempDirectory,
        removeTempDirectory,
      },
    );

    expect(env.RUNTIME_SECRETS_MASTER_KEY).toBe(generated);
    const [compileCommand, compileArgs] = execute.mock.calls[1];
    expect(compileCommand).toBe("/usr/bin/xcrun");
    expect(compileArgs).toContain("clang");
    expect(compileArgs).not.toContain(generated);

    const [writeCommand, writeArgs, writeOptions] = execute.mock.calls[2];
    expect(writeCommand).toBe("/private/tmp/daily-ev-keychain-test/keychain-write");
    expect(writeArgs).toEqual(["operator", LOCAL_RUNTIME_SECRET_KEYCHAIN_SERVICE]);
    expect(writeArgs).not.toContain(generated);
    expect(writeOptions).toEqual(expect.objectContaining({ input: `${generated}\n`, encoding: "utf8" }));
    expect(removeTempDirectory).toHaveBeenCalledWith("/private/tmp/daily-ev-keychain-test");
  });

  it("uses Security.framework and reads the new key only from stdin", () => {
    const helper = readFileSync(path.resolve("scripts/macos-keychain-write.m"), "utf8");

    expect(helper).toContain("readDataToEndOfFile");
    expect(helper).toContain("SecItemAdd");
    expect(helper).toContain("SecItemUpdate");
    expect(helper).not.toContain("system(");
  });

  it("cleans the ephemeral helper and returns a stable error on compilation failure", () => {
    const generated = "must-not-appear-in-errors";
    const execute = vi.fn()
      .mockReturnValueOnce({ status: 44, stdout: "", stderr: "item not found" })
      .mockReturnValueOnce({ status: 1, stdout: "", stderr: generated });
    const removeTempDirectory = vi.fn();

    expect(() => injectLocalRuntimeSecretMasterKey(
      { NODE_ENV: "development" },
      {
        platform: "darwin",
        account: "operator",
        execute,
        createSecret: () => generated,
        createTempDirectory: () => "/private/tmp/daily-ev-keychain-failed",
        removeTempDirectory,
      },
    )).toThrow("macOS Keychain helper compilation failed");
    expect(removeTempDirectory).toHaveBeenCalledWith("/private/tmp/daily-ev-keychain-failed");
  });

  it("fails closed when Keychain cannot be read", () => {
    const execute = vi.fn(() => ({ status: 36, stdout: "", stderr: "interaction denied" }));

    expect(() => injectLocalRuntimeSecretMasterKey(
      { NODE_ENV: "development" },
      { platform: "darwin", account: "operator", execute },
    )).toThrow("macOS Keychain runtime-secret lookup failed");
    expect(execute).toHaveBeenCalledOnce();
  });
});
