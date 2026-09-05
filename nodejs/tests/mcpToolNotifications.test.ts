import { describe, expect, it, vi } from "vitest";
import {
  createGuardedMcpToolNotifier,
  MCP_TOOL_NOTIFICATION_LIMIT,
  McpToolCancelledError,
  McpToolNotificationError,
  type McpToolNotificationExtra,
} from "../src/mcp/toolNotifications.js";

function harness(input: { progressToken?: string | number; aborted?: boolean } = {}) {
  const controller = new AbortController();
  if (input.aborted) controller.abort();
  const sendLoggingMessage = vi.fn(async () => undefined);
  const sendNotification = vi.fn(async () => undefined);
  const extra: McpToolNotificationExtra = {
    signal: controller.signal,
    requestId: "tool-request-1",
    sessionId: "session-1",
    _meta: input.progressToken === undefined ? {} : { progressToken: input.progressToken },
    sendNotification,
  };
  const notifier = createGuardedMcpToolNotifier({ sendLoggingMessage } as any, extra);
  return { controller, notifier, sendLoggingMessage, sendNotification };
}

describe("guarded MCP tool notifications", () => {
  it("emits allowlisted logs and request-scoped monotonic progress", async () => {
    const { notifier, sendLoggingMessage, sendNotification } = harness({ progressToken: "progress-1" });

    await notifier.checkpoint(10, "business.search.started", { limit: 5 });
    await notifier.checkpoint(35, "business.search.querying");

    expect(sendLoggingMessage).toHaveBeenNthCalledWith(1, {
      level: "info",
      logger: "daily-ev.mcp.workflow",
      data: {
        event: "business.search.started",
        message: "Preparing bounded business-news search.",
        limit: 5,
      },
    }, "session-1");
    expect(sendNotification).toHaveBeenNthCalledWith(2, {
      method: "notifications/progress",
      params: {
        progressToken: "progress-1",
        progress: 35,
        total: 100,
        message: "Querying the read-only news evidence store.",
      },
    });
  });

  it("rejects regressions, unknown stages, unsafe detail keys, and unbounded counters", async () => {
    const { notifier } = harness({ progressToken: 7 });
    await notifier.checkpoint(20, "editorial.prepare.started");

    await expect(notifier.checkpoint(20, "editorial.prepare.querying"))
      .rejects.toBeInstanceOf(McpToolNotificationError);
    await expect(notifier.info("not-allowlisted" as any))
      .rejects.toBeInstanceOf(McpToolNotificationError);
    await expect(notifier.info("editorial.prepare.querying", { title: 1 } as any))
      .rejects.toBeInstanceOf(McpToolNotificationError);
    await expect(notifier.info("editorial.prepare.querying", { current: 10_001 }))
      .rejects.toBeInstanceOf(McpToolNotificationError);
  });

  it("caps notifications and treats transport delivery as best effort", async () => {
    const { notifier, sendLoggingMessage, sendNotification } = harness({ progressToken: 11 });
    sendLoggingMessage.mockRejectedValue(new Error("logging transport unavailable"));
    sendNotification.mockRejectedValue(new Error("progress transport unavailable"));

    for (let progress = 0; progress <= MCP_TOOL_NOTIFICATION_LIMIT; progress += 1) {
      await expect(notifier.checkpoint(progress, "business.pipeline.querying")).resolves.toBeUndefined();
    }

    expect(sendLoggingMessage).toHaveBeenCalledTimes(MCP_TOOL_NOTIFICATION_LIMIT);
    expect(sendNotification).toHaveBeenCalledTimes(MCP_TOOL_NOTIFICATION_LIMIT);
  });

  it("does not emit progress without the request token and exposes explicit cancellation", async () => {
    const withoutProgress = harness();
    await withoutProgress.notifier.checkpoint(10, "business.brief.started");
    expect(withoutProgress.sendLoggingMessage).toHaveBeenCalledOnce();
    expect(withoutProgress.sendNotification).not.toHaveBeenCalled();

    const cancelled = harness({ aborted: true });
    expect(() => cancelled.notifier.assertActive()).toThrow(McpToolCancelledError);
  });
});
