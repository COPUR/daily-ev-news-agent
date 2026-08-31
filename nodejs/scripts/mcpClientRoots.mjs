import path from "node:path";
import { pathToFileURL } from "node:url";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const MAX_CLIENT_ROOTS = 16;

function toRoot(value, index) {
  const input = String(value || "").trim();
  if (!input) return null;
  const uri = input.startsWith("file:")
    ? new URL(input)
    : pathToFileURL(path.resolve(input));
  if (uri.protocol !== "file:" || uri.hostname || uri.search || uri.hash) {
    throw new Error("MCP Roots must be local file:// URIs or filesystem paths.");
  }
  return { uri: uri.toString(), name: `approved-news-root-${index + 1}` };
}

export function mcpRootsFromCsv(value) {
  const roots = String(value || "")
    .split(",")
    .map((entry, index) => toRoot(entry, index))
    .filter(Boolean);
  if (roots.length > MAX_CLIENT_ROOTS) throw new Error(`At most ${MAX_CLIENT_ROOTS} MCP Roots are allowed.`);
  return roots;
}

export function installMcpClientRoots(client, roots) {
  const approved = Object.freeze(roots.map((root) => Object.freeze({ ...root })));
  client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: [...approved] }));
}
