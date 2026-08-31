import { describe, expect, it, vi } from "vitest";
import {
  assertGeneratedNewsAllowed,
  isGeneratedNewsAllowed,
  McpRootAuthorizationError,
} from "../src/mcp/rootAuthorization.js";

function rootsClient(roots: string[], supported = true) {
  return {
    getClientCapabilities: vi.fn(() => supported ? { roots: { listChanged: true } } : undefined),
    listRoots: vi.fn(async () => ({ roots: roots.map((uri) => ({ uri })) })),
  } as any;
}

describe("MCP Roots authorization", () => {
  const serverPolicy = ["file:///srv/daily-ev/news/", "file:///srv/daily-ev/newsletters/"];

  it("requires the requested news path to be inside both server and client roots", async () => {
    const client = rootsClient(["file:///srv/daily-ev/news/approved/"]);

    await expect(isGeneratedNewsAllowed(
      client,
      "file:///srv/daily-ev/news/approved/2026-08-22.json",
      serverPolicy,
    )).resolves.toBe(true);
    expect(client.listRoots).toHaveBeenCalledWith(undefined, expect.objectContaining({
      timeout: 5_000,
      maxTotalTimeout: 5_000,
    }));
  });

  it("fails closed for missing capability, lookup failure, traversal, and prefix confusion", async () => {
    await expect(isGeneratedNewsAllowed(
      rootsClient(["file:///srv/daily-ev/news/"], false),
      "file:///srv/daily-ev/news/item.json",
      serverPolicy,
    )).resolves.toBe(false);

    const failing = rootsClient([]);
    failing.listRoots.mockRejectedValue(new Error("client disconnected"));
    await expect(isGeneratedNewsAllowed(
      failing,
      "file:///srv/daily-ev/news/item.json",
      serverPolicy,
    )).resolves.toBe(false);

    await expect(isGeneratedNewsAllowed(
      rootsClient(["file:///srv/daily-ev/news/"]),
      "file:///srv/daily-ev/news/../secrets.txt",
      serverPolicy,
    )).resolves.toBe(false);
    await expect(isGeneratedNewsAllowed(
      rootsClient(["file:///srv/daily-ev/news/"]),
      "file:///srv/daily-ev/news-archive/item.json",
      serverPolicy,
    )).resolves.toBe(false);
  });

  it("rejects ambiguous or oversized client root declarations", async () => {
    for (const requested of [
      "https://example.com/news/item.json",
      "file://remote-host/srv/daily-ev/news/item.json",
      "file:///srv/daily-ev/news/item.json?version=1",
      "file:///srv/daily-ev/news/%2Fetc/passwd",
    ]) {
      await expect(isGeneratedNewsAllowed(
        rootsClient(["file:///srv/daily-ev/news/"]),
        requested,
        serverPolicy,
      )).resolves.toBe(false);
    }

    const roots = Array.from({ length: 33 }, (_, index) => `file:///srv/daily-ev/news/root-${index}/`);
    await expect(isGeneratedNewsAllowed(
      rootsClient(roots),
      "file:///srv/daily-ev/news/root-0/item.json",
      serverPolicy,
    )).resolves.toBe(false);
  });

  it("throws only a sanitized authorization error", async () => {
    await expect(assertGeneratedNewsAllowed(
      rootsClient([]),
      "file:///srv/daily-ev/news/private/item.json",
      serverPolicy,
    )).rejects.toEqual(new McpRootAuthorizationError());
  });
});
