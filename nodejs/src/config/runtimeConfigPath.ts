import path from "node:path";

export function resolveRuntimeConfigFilePath(
  configuredPath: unknown,
  workingDirectory: string = process.cwd(),
): string {
  const raw = String(configuredPath ?? "").trim();
  if (raw.includes("\u0000")) throw new Error("RUNTIME_CONFIG_FILE contains an invalid null byte");
  return path.resolve(workingDirectory, raw || ".env");
}
