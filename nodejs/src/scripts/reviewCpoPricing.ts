import { listSupportedCpoReviewers, reviewCpoPricing } from "../services/cpoPricing/index.js";
import { formatCpoPricingForDisplay } from "../services/cpoPricing/presentation.js";

function parseArgs(argv: string[]): { cpoKey: string | null; json: boolean } {
  let cpoKey: string | null = null;
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const token = String(argv[i] || "").trim();
    if (token === "--json") {
      json = true;
      continue;
    }
    if (token === "--cpo") {
      cpoKey = String(argv[i + 1] || "").trim() || null;
      i += 1;
      continue;
    }
    if (token.startsWith("--cpo=")) {
      cpoKey = token.slice("--cpo=".length).trim() || null;
      continue;
    }
    if (!token.startsWith("-") && !cpoKey) {
      cpoKey = token;
    }
  }
  return { cpoKey, json };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.cpoKey) {
    // eslint-disable-next-line no-console
    console.error(`Missing --cpo argument. Supported: ${listSupportedCpoReviewers().join(", ")}`);
    process.exit(1);
  }

  const result = await reviewCpoPricing(args.cpoKey);
  if (args.json) {
    // eslint-disable-next-line no-console
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  // eslint-disable-next-line no-console
  console.log(formatCpoPricingForDisplay(result));
}

main().catch((error) => {
  // eslint-disable-next-line no-console
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
