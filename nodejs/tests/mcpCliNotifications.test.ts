import { afterEach, describe, expect, it, vi } from "vitest";
// The smoke helper is intentionally plain ESM so it can run directly under Node.
// @ts-expect-error JavaScript smoke helper has no separate declaration file.
import { installMcpCliNotificationHandlers } from "../scripts/mcpCliNotifications.mjs";

describe("MCP CLI notification callbacks", () => {
  afterEach(() => vi.restoreAllMocks());

  it("prints bounded progress to stderr and re-redacts unsafe logging payloads", () => {
    let loggingHandler: ((notification: any) => void) | undefined;
    const client = {
      setNotificationHandler: vi.fn((_schema, handler) => {
        loggingHandler = handler;
      }),
    };
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const requestOptions = installMcpCliNotificationHandlers(client);

    loggingHandler?.({
      params: {
        level: "info",
        data: { event: "test", accidental: "sk-exampleCredential123" },
      },
    });
    requestOptions.onprogress({ progress: 35, total: 100, message: "Querying bounded evidence." });

    const output = stderr.mock.calls.map(([value]) => String(value)).join("");
    expect(output).toContain("[REDACTED_CREDENTIAL]");
    expect(output).not.toContain("sk-exampleCredential123");
    expect(output).toContain("35/100 (35.0%)");
    expect(requestOptions).toMatchObject({
      resetTimeoutOnProgress: true,
      maxTotalTimeout: 3_600_000,
    });
  });
});
