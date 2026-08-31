import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import axios from "axios";
import { buildSanitizedCpoLicenseCatalog } from "../services/cpoPricingEngine/licenseCatalog.js";

const EPDK_LICENSE_ENDPOINT = "https://apigateway.epdk.gov.tr/sarjAgiIsletmeciLisansiSorgula";

type Options = {
  apply: boolean;
  inputJsonPath: string | null;
  outputPath: string;
};

function parseArgs(argv: string[]): Options {
  let apply = false;
  let inputJsonPath: string | null = null;
  let outputPath = "./data/cpo/epdk_licenses_current.csv";
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--apply") apply = true;
    if (token === "--input-json") inputJsonPath = argv[++index] || null;
    if (token === "--output") outputPath = argv[++index] || outputPath;
  }
  return { apply, inputJsonPath, outputPath };
}

async function loadPayload(options: Options): Promise<unknown> {
  if (options.inputJsonPath) {
    return JSON.parse(await fs.readFile(path.resolve(options.inputJsonPath), "utf8"));
  }
  const response = await axios.request({
    method: "GET",
    url: EPDK_LICENSE_ENDPOINT,
    headers: { "Content-Type": "application/json" },
    data: { lisansDurumu: ["ONAYLANDI"] },
    timeout: 30_000,
    validateStatus: () => true,
  });
  if (response.status !== 200) {
    throw new Error(`EPDK license request failed with HTTP ${response.status}.`);
  }
  return response.data;
}

async function writeAtomically(outputPath: string, content: string): Promise<void> {
  const absolutePath = path.resolve(outputPath);
  await fs.mkdir(path.dirname(absolutePath), { recursive: true });
  const temporaryPath = `${absolutePath}.tmp-${process.pid}`;
  await fs.writeFile(temporaryPath, content, { encoding: "utf8", mode: 0o644 });
  await fs.rename(temporaryPath, absolutePath);
}

export async function refreshCpoLicenseCatalog(options: Options): Promise<Record<string, unknown>> {
  const payload = await loadPayload(options);
  const catalog = buildSanitizedCpoLicenseCatalog(payload);
  const sha256 = createHash("sha256").update(catalog.sanitizedCsv).digest("hex");
  if (options.apply) {
    await writeAtomically(options.outputPath, catalog.sanitizedCsv);
  }
  return {
    applied: options.apply,
    source: EPDK_LICENSE_ENDPOINT,
    outputPath: path.resolve(options.outputPath),
    rowCount: catalog.rowCount,
    sha256,
  };
}

async function main(): Promise<void> {
  const result = await refreshCpoLicenseCatalog(parseArgs(process.argv.slice(2)));
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

const entrypoint = process.argv[1] || "";
if (entrypoint.endsWith("refreshCpoLicenseCatalog.ts") || entrypoint.endsWith("refreshCpoLicenseCatalog.js")) {
  main().catch((error) => {
    process.stderr.write(`cpo:catalog:refresh failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
