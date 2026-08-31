import { describe, expect, it, vi } from "vitest";
// The smoke helper is intentionally plain ESM so it can run directly under Node.
// @ts-expect-error JavaScript smoke helper has no separate declaration file.
import { installMcpClientRoots, mcpRootsFromCsv } from "../scripts/mcpClientRoots.mjs";

describe("MCP client Roots callback", () => {
  it("normalizes bounded local paths and installs the standard roots/list handler", async () => {
    let handler: (() => Promise<unknown>) | undefined;
    const client = {
      setRequestHandler: vi.fn((_schema, callback) => { handler = callback; }),
    };
    const roots = mcpRootsFromCsv("/srv/daily-ev/news,file:///srv/daily-ev/newsletters/");

    installMcpClientRoots(client, roots);

    expect(await handler?.()).toEqual({ roots: [
      expect.objectContaining({ uri: "file:///srv/daily-ev/news" }),
      expect.objectContaining({ uri: "file:///srv/daily-ev/newsletters/" }),
    ] });
  });

  it("rejects remote and query-bearing roots", () => {
    expect(() => mcpRootsFromCsv("file://remote-host/news")).toThrow(/local file/i);
    expect(() => mcpRootsFromCsv("file:///srv/news?all=true")).toThrow(/local file/i);
  });
});
