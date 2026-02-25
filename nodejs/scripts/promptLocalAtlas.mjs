#!/usr/bin/env node

const DEFAULT_APP_BASE_URL = "http://127.0.0.1:8000";
const DEFAULT_MODEL = "gpt-4o-mini";

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = String(argv[i] || "");
    if (!token) continue;
    if (token === "--") {
      out._.push(...argv.slice(i + 1));
      break;
    }
    if (!token.startsWith("--")) {
      out._.push(token);
      continue;
    }
    const pair = token.slice(2);
    const eqIndex = pair.indexOf("=");
    if (eqIndex >= 0) {
      out[pair.slice(0, eqIndex)] = pair.slice(eqIndex + 1);
      continue;
    }
    const next = argv[i + 1];
    if (next != null && !String(next).startsWith("--")) {
      out[pair] = next;
      i += 1;
      continue;
    }
    out[pair] = "true";
  }
  return out;
}

function parseBool(value, fallback) {
  if (value == null) return fallback;
  const normalized = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return fallback;
}

function trimSlashes(value) {
  return String(value || "").trim().replace(/\/+$/, "");
}

function printHelp() {
  process.stdout.write(
    [
      "Usage:",
      "  node scripts/promptLocalAtlas.mjs --prompt \"Your instruction\"",
      "  node scripts/promptLocalAtlas.mjs \"Your instruction\"",
      "",
      "Options:",
      "  --base-url <url>             API base URL (default: http://127.0.0.1:8000)",
      "  --prompt <text>              User prompt (or pass as positional args / stdin)",
      "  --system-prompt <text>       Optional system prompt",
      "  --model <id>                 Atlas model override (default: gpt-4o-mini)",
      "  --endpoint-url <url>         Atlas chat completions endpoint override",
      "  --api-key <key>              Atlas API key override",
      "  --article-id <id>            Optional article context id",
      "  --include-article-context    Include article text context",
      "  --store <true|false>         Persist run in DB (default: true)",
      "  --label <text>               Optional run label",
      "  --auth-bearer-token <token>  Optional app bearer token",
      "  --json                       Print raw JSON response",
      "  --help                       Show this help",
      "",
      "Env fallbacks:",
      "  APP_BASE_URL, UAT_BASE_URL",
      "  ATLAS_ENDPOINT_URL, UAT_LOCAL_LLM_ENDPOINT_URL",
      "  ATLAS_MODEL, UAT_LOCAL_LLM_MODEL",
      "  ATLAS_API_KEY, OPENAI_API_KEY, UAT_LOCAL_LLM_API_KEY",
      "  APP_AUTH_BEARER_TOKEN, UAT_AUTH_BEARER_TOKEN",
      "",
      "Example:",
      "  GITPOD_WORKSPACE_URL=https://<workspace>.gitpod.dev \\",
      "  ATLAS_API_KEY=*** \\",
      "  node scripts/promptLocalAtlas.mjs \\",
      "    --label \"atlas-uat\" \\",
      "    --prompt \"Run Gitpod UAT and return only command + checklist.\"",
      "",
    ].join("\n"),
  );
}

async function readStdinText() {
  if (process.stdin.isTTY) return "";
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString("utf8").trim();
}

function fail(message) {
  process.stderr.write(`[atlas-prompt] ERROR: ${message}\n`);
  process.exit(1);
}

function info(message) {
  process.stdout.write(`[atlas-prompt] ${message}\n`);
}

function formatError(error) {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause;
  if (!cause || typeof cause !== "object") return error.message;
  const parts = [];
  if (typeof cause.code === "string" && cause.code.trim()) parts.push(cause.code.trim());
  if (typeof cause.message === "string" && cause.message.trim()) parts.push(cause.message.trim());
  if (!parts.length) return error.message;
  return `${error.message} (${parts.join(": ")})`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  const positionalPrompt = args._.join(" ").trim();
  const stdinPrompt = await readStdinText();
  const userPrompt = String(args.prompt || positionalPrompt || stdinPrompt || "").trim();
  if (!userPrompt) {
    printHelp();
    fail("Missing prompt text");
  }

  const baseUrl = trimSlashes(args["base-url"] || process.env.APP_BASE_URL || process.env.UAT_BASE_URL || DEFAULT_APP_BASE_URL);
  const endpoint = `${baseUrl}/local-llm/prompt`;
  const systemPrompt = String(args["system-prompt"] || "").trim();
  const endpointUrl = String(
    args["endpoint-url"] || process.env.ATLAS_ENDPOINT_URL || process.env.UAT_LOCAL_LLM_ENDPOINT_URL || "",
  ).trim();
  const model = String(args.model || process.env.ATLAS_MODEL || process.env.UAT_LOCAL_LLM_MODEL || DEFAULT_MODEL).trim();
  const apiKey = String(
    args["api-key"] ||
      process.env.ATLAS_API_KEY ||
      process.env.OPENAI_API_KEY ||
      process.env.UAT_LOCAL_LLM_API_KEY ||
      "",
  ).trim();
  const label = String(args.label || "").trim();
  const authBearerToken = String(
    args["auth-bearer-token"] || process.env.APP_AUTH_BEARER_TOKEN || process.env.UAT_AUTH_BEARER_TOKEN || "",
  ).trim();
  const includeArticleContext = parseBool(args["include-article-context"], false);
  const store = parseBool(args.store, true);
  const articleIdRaw = String(args["article-id"] || "").trim();
  const articleId = articleIdRaw ? Number(articleIdRaw) : null;
  if (articleIdRaw && !Number.isFinite(articleId)) {
    fail(`Invalid --article-id value: ${articleIdRaw}`);
  }

  const payload = {
    userPrompt,
    store,
    includeArticleContext,
    ...(systemPrompt ? { systemPrompt } : {}),
    ...(label ? { label } : {}),
    ...(Number.isFinite(articleId) ? { articleId } : {}),
    ...(endpointUrl ? { endpointUrl } : {}),
    ...(model ? { model } : {}),
    ...(apiKey ? { apiKey } : {}),
  };

  info(`POST ${endpoint}`);
  info(`model=${model}${endpointUrl ? ` endpoint=${endpointUrl}` : ""}${label ? ` label=${label}` : ""}`);
  const controller = new AbortController();
  const timeoutMs = 120000;
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(authBearerToken ? { Authorization: `Bearer ${authBearerToken}` } : {}),
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    const text = await response.text();
    let json = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }

    if (!response.ok) {
      const detail = json?.detail || text || `<empty ${response.status}>`;
      fail(`HTTP ${response.status} from /local-llm/prompt: ${String(detail).slice(0, 400)}`);
    }

    if (parseBool(args.json, false)) {
      process.stdout.write(`${JSON.stringify(json ?? { raw: text }, null, 2)}\n`);
      return;
    }

    const output = String(json?.output?.content || "").trim();
    if (output) {
      process.stdout.write(`${output}\n`);
      return;
    }
    process.stdout.write(`${JSON.stringify(json ?? { raw: text }, null, 2)}\n`);
  } finally {
    clearTimeout(timeout);
  }
}

main().catch((error) => {
  fail(formatError(error));
});
