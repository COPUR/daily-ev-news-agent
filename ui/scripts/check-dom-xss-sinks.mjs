import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const uiRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sourceRoot = path.join(uiRoot, "src");
const sourceExtensions = new Set([".js", ".jsx", ".mjs", ".ts", ".tsx"]);
const forbiddenSinks = [
  { label: "innerHTML use", pattern: /\.innerHTML\b/ },
  { label: "outerHTML use", pattern: /\.outerHTML\b/ },
  { label: "insertAdjacentHTML call", pattern: /\.insertAdjacentHTML\s*\(/ },
  { label: "document.write call", pattern: /\bdocument\.write(?:ln)?\s*\(/ },
];

async function sourceFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const absolutePath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await sourceFiles(absolutePath)));
    } else if (sourceExtensions.has(path.extname(entry.name))) {
      files.push(absolutePath);
    }
  }
  return files;
}

const violations = [];
let dpopSource = "";
let oauthSource = "";
let tokenManagerSource = "";
for (const filename of await sourceFiles(sourceRoot)) {
  const source = await readFile(filename, "utf8");
  const relative = path.relative(sourceRoot, filename);
  if (relative === path.join("auth", "dpop.ts")) dpopSource = source;
  if (relative === path.join("auth", "oauthClient.ts")) oauthSource = source;
  if (relative === path.join("auth", "tokenManager.ts")) tokenManagerSource = source;
  const lines = source.split(/\r?\n/);
  for (const { label, pattern } of forbiddenSinks) {
    lines.forEach((line, index) => {
      if (pattern.test(line)) {
        violations.push(`${path.relative(uiRoot, filename)}:${index + 1}: ${label}`);
      }
    });
  }
}

if (!dpopSource.includes('url.search = ""') || !dpopSource.includes("htu: canonicalizeDpopHtu(args.htu)")) {
  violations.push("src/auth/dpop.ts: DPoP htu must be canonicalized without query or fragment");
}
if (!dpopSource.includes('extractable: false') || dpopSource.includes("privateJwk")) {
  violations.push("src/auth/dpop.ts: DPoP private keys must remain non-exportable");
}
if (tokenManagerSource.includes("sessionStorage") || tokenManagerSource.includes("localStorage")) {
  violations.push("src/auth/tokenManager.ts: OAuth tokens and DPoP keys must remain memory-only");
}
if (!tokenManagerSource.includes("new URL(requestUrl).origin !== this.apiOrigin")) {
  violations.push("src/auth/tokenManager.ts: OAuth/DPoP credentials must be pinned to the configured API origin");
}
const transactionType = oauthSource.match(/type OAuthTransaction = \{([\s\S]*?)\n\};/)?.[1] || "";
if (transactionType.includes("keyPair") || transactionType.includes("private")) {
  violations.push("src/auth/oauthClient.ts: persisted OAuth transaction must not contain a DPoP private key");
}
if (!oauthSource.includes("TX_TTL_MS") || !oauthSource.includes("now - createdAt <= TX_TTL_MS")) {
  violations.push("src/auth/oauthClient.ts: persisted OAuth state and PKCE verifier must expire");
}
if (oauthSource.indexOf("storageClearTransaction();", oauthSource.indexOf("async handleRedirectCallback"))
    > oauthSource.indexOf("await this.postToken", oauthSource.indexOf("async handleRedirectCallback"))) {
  violations.push("src/auth/oauthClient.ts: OAuth state and PKCE verifier must be consumed before token exchange");
}

if (violations.length > 0) {
  process.stderr.write(`Unsafe DOM sinks detected:\n${violations.map((violation) => `- ${violation}`).join("\n")}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write("UI DOM XSS sink guardrail passed.\n");
}
