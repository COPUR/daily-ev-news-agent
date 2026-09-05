import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

export const MCP_TOOL_PROGRESS_TOTAL = 100;
export const MCP_TOOL_NOTIFICATION_LIMIT = 32;

const SAFE_STAGE_MESSAGES = {
  "business.search.started": "Preparing bounded business-news search.",
  "business.search.querying": "Querying the read-only news evidence store.",
  "business.search.formatting": "Applying output minimization and redaction.",
  "business.search.completed": "Business-news search completed.",
  "business.search.failed": "Business-news search stopped safely.",
  "business.brief.started": "Preparing the bounded daily business brief query.",
  "business.brief.querying": "Loading the daily brief and its evidence projection.",
  "business.brief.formatting": "Applying output minimization and redaction.",
  "business.brief.completed": "Daily business brief query completed.",
  "business.brief.failed": "Daily business brief query stopped safely.",
  "business.pipeline.started": "Preparing the bounded pipeline report query.",
  "business.pipeline.querying": "Loading safe pipeline counters and source outcomes.",
  "business.pipeline.formatting": "Applying output minimization and redaction.",
  "business.pipeline.completed": "Pipeline report query completed.",
  "business.pipeline.failed": "Pipeline report query stopped safely.",
  "editorial.queue.started": "Preparing the bounded editorial approval queue query.",
  "editorial.queue.querying": "Loading minimized editorial draft projections.",
  "editorial.queue.completed": "Editorial approval queue query completed.",
  "editorial.queue.failed": "Editorial approval queue query stopped safely.",
  "editorial.prepare.started": "Starting guarded editorial draft preparation.",
  "editorial.prepare.capability_checked": "Sampling capability and bounded input checks passed.",
  "editorial.prepare.querying": "Loading recent eligible Tesla news candidates.",
  "editorial.prepare.localization_started": "Requesting client-selected localization and translation.",
  "editorial.prepare.localization_completed": "Localization and translation response received.",
  "editorial.prepare.homologation_started": "Requesting evidence and house-style homologation.",
  "editorial.prepare.homologation_completed": "Homologation response received for deterministic validation.",
  "editorial.prepare.finalizing": "Finalizing validated pending-approval results.",
  "editorial.prepare.completed": "Editorial draft preparation completed.",
  "editorial.prepare.failed": "Editorial draft preparation stopped safely.",
  "editorial.review.started": "Loading the pending editorial draft.",
  "editorial.review.awaiting_human": "Waiting for an explicit human review decision.",
  "editorial.review.applying": "Applying the confirmed human review decision.",
  "editorial.review.completed": "Editorial review workflow completed.",
  "editorial.review.failed": "Editorial review workflow stopped safely.",
  "editorial.publish.started": "Loading the approved immutable draft.",
  "editorial.publish.awaiting_human": "Waiting for explicit action-time publication confirmation.",
  "editorial.publish.publishing": "Validating approval and publishing the immutable approved text.",
  "editorial.publish.completed": "Publication workflow completed and delivery state recorded.",
  "editorial.publish.failed": "Publication workflow stopped safely.",
  "pipeline.preview.started": "Preparing a bounded manual pipeline preview.",
  "pipeline.preview.authorizing": "Validating the local operator session and execution scope.",
  "pipeline.preview.evaluating": "Evaluating source, concurrency, cooldown, and rate policies.",
  "pipeline.preview.completed": "Manual pipeline preview completed.",
  "pipeline.preview.failed": "Manual pipeline preview stopped safely.",
  "pipeline.trigger.started": "Preparing an ingestion-only pipeline command.",
  "pipeline.trigger.authorizing": "Validating the local operator session and execution scope.",
  "pipeline.trigger.preparing": "Building the authoritative command preview and confirmation digest.",
  "pipeline.trigger.awaiting_human": "Waiting for explicit action-time human confirmation.",
  "pipeline.trigger.accepting": "Persisting the command, audit decision, and outbox event atomically.",
  "pipeline.trigger.completed": "Ingestion-only pipeline command workflow completed.",
  "pipeline.trigger.failed": "Ingestion-only pipeline command workflow stopped safely.",
  "pipeline.retry.started": "Preparing an immutable failed-source retry command.",
  "pipeline.retry.authorizing": "Validating the local operator session and execution scope.",
  "pipeline.retry.preparing": "Deriving the retry set from persisted failed source outcomes.",
  "pipeline.retry.awaiting_human": "Waiting for explicit action-time human confirmation.",
  "pipeline.retry.accepting": "Persisting the retry command, audit decision, and outbox event atomically.",
  "pipeline.retry.completed": "Failed-source retry command workflow completed.",
  "pipeline.retry.failed": "Failed-source retry command workflow stopped safely.",
  "pipeline.status.started": "Preparing a minimized pipeline command status query.",
  "pipeline.status.authorizing": "Validating the local operator session and execution scope.",
  "pipeline.status.querying": "Loading command delivery and pipeline run projections.",
  "pipeline.status.completed": "Pipeline command status query completed.",
  "pipeline.status.failed": "Pipeline command status query stopped safely.",
} as const;

const SAFE_DETAIL_KEYS = new Set([
  "candidates",
  "created",
  "current",
  "existing",
  "failed",
  "limit",
  "total",
]);
const MAX_SAFE_COUNTER = 10_000;

export type McpToolStage = keyof typeof SAFE_STAGE_MESSAGES;
export type McpToolSafeDetails = Partial<Record<
  "candidates" | "created" | "current" | "existing" | "failed" | "limit" | "total",
  number
>>;

export type McpToolNotificationExtra = {
  signal: AbortSignal;
  requestId: string | number;
  sessionId?: string;
  _meta?: { progressToken?: string | number; [key: string]: unknown };
  sendNotification(notification: {
    method: "notifications/progress";
    params: {
      progressToken: string | number;
      progress: number;
      total: number;
      message: string;
    };
  }): Promise<void>;
};

export class McpToolNotificationError extends Error {}
export class McpToolCancelledError extends Error {
  constructor() {
    super("MCP tool operation was cancelled before completion.");
  }
}

function safeStage(stage: McpToolStage): string {
  const message = SAFE_STAGE_MESSAGES[stage];
  if (!message) throw new McpToolNotificationError("MCP notification stage is not allowlisted.");
  return message;
}

function safeDetails(details: McpToolSafeDetails): McpToolSafeDetails {
  const normalized: McpToolSafeDetails = {};
  for (const [key, value] of Object.entries(details)) {
    if (!SAFE_DETAIL_KEYS.has(key)) {
      throw new McpToolNotificationError("MCP notification detail key is not allowlisted.");
    }
    if (!Number.isSafeInteger(value) || Number(value) < 0 || Number(value) > MAX_SAFE_COUNTER) {
      throw new McpToolNotificationError("MCP notification counters must be bounded non-negative integers.");
    }
    (normalized as Record<string, number>)[key] = Number(value);
  }
  return normalized;
}

export class GuardedMcpToolNotifier {
  private lastProgress = -1;
  private loggingNotifications = 0;
  private progressNotifications = 0;

  constructor(
    private readonly server: Pick<McpServer, "sendLoggingMessage">,
    private readonly extra: McpToolNotificationExtra,
  ) {}

  assertActive(): void {
    if (this.extra.signal.aborted) throw new McpToolCancelledError();
  }

  async info(stage: McpToolStage, details: McpToolSafeDetails = {}): Promise<void> {
    await this.log("info", stage, details);
  }

  async failure(stage: McpToolStage, details: McpToolSafeDetails = {}): Promise<void> {
    await this.log("warning", stage, details);
  }

  async checkpoint(
    progress: number,
    stage: McpToolStage,
    details: McpToolSafeDetails = {},
  ): Promise<void> {
    if (!Number.isInteger(progress) || progress < 0 || progress > MCP_TOOL_PROGRESS_TOTAL) {
      throw new McpToolNotificationError("MCP progress must be an integer between 0 and 100.");
    }
    if (progress <= this.lastProgress) {
      throw new McpToolNotificationError("MCP progress must be strictly monotonic.");
    }
    const message = safeStage(stage);
    const normalizedDetails = safeDetails(details);
    this.lastProgress = progress;
    await this.log("info", stage, normalizedDetails);

    const progressToken = this.extra._meta?.progressToken;
    if (progressToken === undefined || this.progressNotifications >= MCP_TOOL_NOTIFICATION_LIMIT) return;
    this.progressNotifications += 1;
    await this.extra.sendNotification({
      method: "notifications/progress",
      params: {
        progressToken,
        progress,
        total: MCP_TOOL_PROGRESS_TOTAL,
        message,
      },
    }).catch(() => undefined);
  }

  private async log(
    level: "info" | "warning",
    stage: McpToolStage,
    details: McpToolSafeDetails,
  ): Promise<void> {
    const message = safeStage(stage);
    const normalizedDetails = safeDetails(details);
    if (this.loggingNotifications >= MCP_TOOL_NOTIFICATION_LIMIT) return;
    this.loggingNotifications += 1;
    await this.server.sendLoggingMessage({
      level,
      logger: "daily-ev.mcp.workflow",
      data: { event: stage, message, ...normalizedDetails },
    }, this.extra.sessionId).catch(() => undefined);
  }
}

export function createGuardedMcpToolNotifier(
  server: Pick<McpServer, "sendLoggingMessage">,
  extra: McpToolNotificationExtra,
): GuardedMcpToolNotifier {
  return new GuardedMcpToolNotifier(server, extra);
}
