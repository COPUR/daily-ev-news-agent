import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const LOCAL_RUNTIME_SECRET_KEYCHAIN_SERVICE = "daily-ev-news-agent.runtime-secrets-master-key";

function defaultAccount(env) {
  return String(env.LOGNAME || env.USER || "").trim();
}

export function injectLocalRuntimeSecretMasterKey(baseEnv, overrides = {}) {
  const runtimeEnv = { ...baseEnv };
  const production = String(runtimeEnv.NODE_ENV || "").trim().toLowerCase() === "production";
  const configuredKey = String(runtimeEnv.RUNTIME_SECRETS_MASTER_KEY || "").trim();
  if (configuredKey || production) return runtimeEnv;

  const platform = overrides.platform ?? process.platform;
  if (platform !== "darwin") return runtimeEnv;

  const account = String(overrides.account ?? defaultAccount(runtimeEnv)).trim();
  if (!account) {
    throw new Error("macOS Keychain runtime-secret account is unavailable");
  }

  const execute = overrides.execute ?? spawnSync;
  const createSecret = overrides.createSecret ?? (() => randomBytes(48).toString("base64url"));
  const createTempDirectory = overrides.createTempDirectory ?? ((prefix) => mkdtempSync(prefix));
  const removeTempDirectory = overrides.removeTempDirectory
    ?? ((directory) => rmSync(directory, { recursive: true, force: true }));
  const readResult = execute(
    "/usr/bin/security",
    ["find-generic-password", "-a", account, "-s", LOCAL_RUNTIME_SECRET_KEYCHAIN_SERVICE, "-w"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );

  if (readResult.status === 0) {
    const storedKey = String(readResult.stdout || "").trim();
    if (!storedKey) throw new Error("macOS Keychain runtime-secret item is empty");
    runtimeEnv.RUNTIME_SECRETS_MASTER_KEY = storedKey;
    return runtimeEnv;
  }
  if (readResult.status !== 44) {
    throw new Error("macOS Keychain runtime-secret lookup failed");
  }

  const generatedKey = createSecret();
  const helperSource = fileURLToPath(new URL("./macos-keychain-write.m", import.meta.url));
  const tempDirectory = createTempDirectory(path.join(tmpdir(), "daily-ev-keychain-"));
  const helperExecutable = path.join(tempDirectory, "keychain-write");
  try {
    const compileResult = execute(
      "/usr/bin/xcrun",
      [
        "clang",
        "-fobjc-arc",
        "-framework",
        "Foundation",
        "-framework",
        "Security",
        helperSource,
        "-o",
        helperExecutable,
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    if (compileResult.status !== 0) {
      throw new Error("macOS Keychain helper compilation failed");
    }

    const writeResult = execute(
      helperExecutable,
      [account, LOCAL_RUNTIME_SECRET_KEYCHAIN_SERVICE],
      {
        encoding: "utf8",
        input: `${generatedKey}\n`,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    if (writeResult.status !== 0) {
      throw new Error("macOS Keychain runtime-secret creation failed");
    }
  } finally {
    removeTempDirectory(tempDirectory);
  }

  runtimeEnv.RUNTIME_SECRETS_MASTER_KEY = generatedKey;
  return runtimeEnv;
}
