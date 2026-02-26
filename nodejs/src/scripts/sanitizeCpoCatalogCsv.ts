import fs from "node:fs";
import path from "node:path";
import { sanitizeCpoCatalogCsv } from "../services/cpoPricingEngine/catalogSanitizer.js";

type CliOptions = {
  inputPath: string;
  outputPath: string;
};

function parseArgs(argv: string[]): CliOptions {
  const defaults: CliOptions = {
    inputPath: "data/cpo/epdk_licenses_2026-02-25.csv",
    outputPath: "data/cpo/epdk_licenses_2026-02-25.csv",
  };

  for (const token of argv) {
    if (token.startsWith("--input=")) {
      const value = token.slice("--input=".length).trim();
      if (value) defaults.inputPath = value;
      continue;
    }
    if (token.startsWith("--output=")) {
      const value = token.slice("--output=".length).trim();
      if (value) defaults.outputPath = value;
    }
  }

  return defaults;
}

function resolvePath(rawPath: string): string {
  if (path.isAbsolute(rawPath)) return rawPath;
  return path.resolve(process.cwd(), rawPath);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const inputPath = resolvePath(options.inputPath);
  const outputPath = resolvePath(options.outputPath);

  if (!fs.existsSync(inputPath)) {
    throw new Error(`Input CSV not found: ${inputPath}`);
  }

  const raw = fs.readFileSync(inputPath, "utf-8");
  const sanitized = sanitizeCpoCatalogCsv(raw);
  if (!sanitized.sanitizedCsv.trim()) {
    throw new Error(`Input CSV appears empty after sanitization: ${inputPath}`);
  }

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, sanitized.sanitizedCsv, "utf-8");

  process.stdout.write(
    `${JSON.stringify(
      {
        ok: true,
        inputPath,
        outputPath,
        rowCount: sanitized.rowCount,
        removedColumnCount: sanitized.removedColumnCount,
        removedHeaders: sanitized.removedHeaders,
        keptHeaders: sanitized.keptHeaders,
      },
      null,
      2,
    )}\n`,
  );
}

const entrypointArg = process.argv[1] || "";
if (entrypointArg.endsWith("sanitizeCpoCatalogCsv.ts") || entrypointArg.endsWith("sanitizeCpoCatalogCsv.js")) {
  main().catch((error) => {
    process.stderr.write(
      `sanitize:cpo-catalog failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  });
}
