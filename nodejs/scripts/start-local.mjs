#!/usr/bin/env node
import { spawn } from "node:child_process";
import { buildLocalRuntimeEnv } from "./local-runtime-env.mjs";
import { injectLocalRuntimeSecretMasterKey } from "./macos-keychain-runtime-secret.mjs";

const runtimeEnv = injectLocalRuntimeSecretMasterKey(buildLocalRuntimeEnv(process.env));

const child = spawn(process.execPath, ["dist/server.js"], {
  cwd: process.cwd(),
  env: runtimeEnv,
  stdio: "inherit",
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => child.kill(signal));
}

child.on("error", (error) => {
  process.stderr.write(`Local runtime failed to start: ${error.message}\n`);
  process.exitCode = 1;
});
child.on("exit", (code, signal) => {
  process.exitCode = code ?? (signal ? 1 : 0);
});
