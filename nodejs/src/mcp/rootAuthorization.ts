import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";

const MAX_ROOT_URI_LENGTH = 2_048;
const MAX_CLIENT_ROOTS = 32;
const ROOTS_REQUEST_TIMEOUT_MS = 5_000;
const ENCODED_SEPARATOR_OR_NUL = /%(?:00|2f|5c)/i;
const DOT_PATH_SEGMENT = /(?:^|\/)\.{1,2}(?:\/|$)/;

type RootsClient = Pick<Server, "getClientCapabilities" | "listRoots">;

export class McpRootAuthorizationError extends Error {
  constructor() {
    super("MCP Roots do not authorize the requested news location.");
    this.name = "McpRootAuthorizationError";
  }
}

function canonicalFilePath(value: string | URL): string | null {
  const raw = value instanceof URL ? value.toString() : String(value || "").trim();
  const dotDecoded = raw.replace(/%2e/gi, ".");
  if (
    !raw
    || raw.length > MAX_ROOT_URI_LENGTH
    || raw.includes("\\")
    || ENCODED_SEPARATOR_OR_NUL.test(raw)
    || DOT_PATH_SEGMENT.test(dotDecoded)
  ) return null;
  try {
    const uri = new URL(raw);
    if (
      uri.protocol !== "file:"
      || uri.hostname
      || uri.username
      || uri.password
      || uri.port
      || uri.search
      || uri.hash
    ) return null;
    return path.resolve(fileURLToPath(uri));
  } catch {
    return null;
  }
}

function containsPath(root: string, requested: string): boolean {
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  return requested === root || requested.startsWith(prefix);
}

function isWithinAnyRoot(requested: string, roots: readonly (string | URL)[]): boolean {
  return roots.some((root) => {
    const canonicalRoot = canonicalFilePath(root);
    return canonicalRoot != null && containsPath(canonicalRoot, requested);
  });
}

/**
 * Checks URI-scope authorization only. A future filesystem adapter must still
 * reject symlinks/TOCTOU at the file-open boundary before reading content.
 */
export async function isGeneratedNewsAllowed(
  client: RootsClient,
  requestedNews: string | URL,
  serverAllowedRoots: readonly (string | URL)[],
): Promise<boolean> {
  const requested = canonicalFilePath(requestedNews);
  if (!requested || serverAllowedRoots.length === 0 || !isWithinAnyRoot(requested, serverAllowedRoots)) {
    return false;
  }
  if (!client.getClientCapabilities()?.roots) return false;

  try {
    const result = await client.listRoots(undefined, {
      timeout: ROOTS_REQUEST_TIMEOUT_MS,
      maxTotalTimeout: ROOTS_REQUEST_TIMEOUT_MS,
    });
    if (result.roots.length > MAX_CLIENT_ROOTS) return false;
    return isWithinAnyRoot(requested, result.roots.map((root) => root.uri));
  } catch {
    return false;
  }
}

export async function assertGeneratedNewsAllowed(
  client: RootsClient,
  requestedNews: string | URL,
  serverAllowedRoots: readonly (string | URL)[],
): Promise<void> {
  if (!await isGeneratedNewsAllowed(client, requestedNews, serverAllowedRoots)) {
    throw new McpRootAuthorizationError();
  }
}
